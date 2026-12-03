#!/usr/bin/env python3
"""Junta os relatórios das ferramentas de segurança e transforma em issues.

Uso:
  achados.py resumo  <pasta>  [--bloquear]   # normaliza, escreve o resumo do job; --bloquear sai com erro se houver achado crítico
  achados.py issues  <pasta>                 # abre/atualiza/fecha issues com o rótulo "seguranca" e reescreve o painel

Cada ferramenta grava um arquivo na pasta (gitleaks.json, semgrep.json, ...). Uma ferramenta
que não gravou o arquivo, ou gravou algo ilegível, conta como "não rodou": as issues dela
não são fechadas nesta rodada (para não fechar por engano quando a ferramenta falha).

Só usa a biblioteca padrão do Python. Nunca escreve o valor de um segredo: só onde ele está.
"""
from __future__ import annotations

import hashlib
import json
import os
import sys
import urllib.error
import urllib.request
from dataclasses import asdict, dataclass, field
from pathlib import Path

GRAVIDADES = ["critico", "alto", "medio", "baixo"]
ROTULO = "seguranca"
ROTULO_PAINEL = "seguranca-painel"
MAX_NOVAS_POR_RODADA = 25


@dataclass
class Achado:
    ferramenta: str
    regra: str
    local: str
    gravidade: str
    titulo: str
    detalhe: str = ""
    correcao: str = ""
    link: str = ""
    id: str = field(default="")

    def __post_init__(self) -> None:
        if self.gravidade not in GRAVIDADES:
            self.gravidade = "baixo"
        if not self.id:
            base = f"{self.ferramenta}|{self.regra}|{self.local}"
            self.id = hashlib.sha256(base.encode()).hexdigest()[:16]


def _ler(pasta: Path, nome: str):
    p = pasta / nome
    if not p.exists() or p.stat().st_size == 0:
        return None
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, UnicodeDecodeError):
        try:  # actionlint/zizmor às vezes escrevem uma linha JSON por item
            return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()]
        except json.JSONDecodeError:
            return None


def _sev(valor: str | None, mapa: dict[str, str], padrao: str = "medio") -> str:
    return mapa.get((valor or "").strip().lower(), padrao)


# ---------------------------------------------------------------- leitores por ferramenta

def gitleaks(d) -> list[Achado]:
    out = []
    for f in d or []:
        local = f"{f.get('File')}:{f.get('StartLine')}"
        commit = (f.get("Commit") or "")[:7]
        out.append(Achado(
            "gitleaks", f.get("RuleID", "?"), f"{local}@{commit}", "critico",
            f"Possível segredo no repositório ({f.get('RuleID')}) em {f.get('File')}",
            detalhe=f"Arquivo `{f.get('File')}`, linha {f.get('StartLine')}, commit `{commit}`. O valor não é mostrado aqui.",
            correcao="Se for um segredo de verdade: revogue/troque o segredo no serviço de origem (apagar do código não basta, ele continua no histórico). "
                     "Se não for segredo, acrescente a impressão digital no `.gitleaksignore`.",
        ))
    return out


def semgrep(d) -> list[Achado]:
    mapa = {"error": "alto", "warning": "medio", "info": "baixo"}
    out = []
    for r in (d or {}).get("results", []):
        ex = r.get("extra", {})
        meta = ex.get("metadata", {}) or {}
        regra = r.get("check_id", "?")
        refs = meta.get("references") or []
        out.append(Achado(
            "semgrep", regra, f"{r.get('path')}:{r.get('start', {}).get('line')}",
            _sev(ex.get("severity"), mapa),
            f"{regra.split('.')[-1]} em {r.get('path')}",
            detalhe=(ex.get("message") or "").strip()[:1500],
            correcao=(ex.get("fix") or ""),
            link=refs[0] if refs else "",
        ))
    return out


def npm_audit(d, origem: str) -> list[Achado]:
    mapa = {"critical": "critico", "high": "alto", "moderate": "medio", "low": "baixo", "info": "baixo"}
    out = []
    for nome, v in ((d or {}).get("vulnerabilities") or {}).items():
        avisos = [x for x in v.get("via", []) if isinstance(x, dict)]
        if not avisos:
            continue  # só depende de outro pacote vulnerável; o aviso fica no pacote de origem
        fix = v.get("fixAvailable")
        if fix is True:
            correcao = "Rodar `npm audit fix` (sem mudança de versão principal)."
        elif isinstance(fix, dict):
            correcao = f"Atualizar `{fix.get('name')}` para {fix.get('version')}" + (" (versão principal nova: conferir os testes)." if fix.get("isSemVerMajor") else ".")
        else:
            correcao = "Sem correção publicada ainda."
        linhas = [f"- {a.get('title')} ({a.get('severity')}, afeta {a.get('range')}) {a.get('url', '')}" for a in avisos]
        out.append(Achado(
            "npm-audit", nome, origem, _sev(v.get("severity"), mapa),
            f"Pacote npm `{nome}` com falha conhecida ({origem})",
            detalhe="\n".join(linhas)[:3000], correcao=correcao,
        ))
    return out


def dotnet(d, origem: str) -> list[Achado]:
    mapa = {"critical": "critico", "high": "alto", "moderate": "medio", "low": "baixo"}
    out = []
    for proj in (d or {}).get("projects", []):
        for fw in proj.get("frameworks", []) or []:
            for tipo in ("topLevelPackages", "transitivePackages"):
                for p in fw.get(tipo, []) or []:
                    for v in p.get("vulnerabilities", []) or []:
                        out.append(Achado(
                            "dotnet", p.get("id", "?"), f"{origem} ({p.get('resolvedVersion')})",
                            _sev(v.get("severity"), mapa),
                            f"Pacote NuGet `{p.get('id')}` {p.get('resolvedVersion')} com falha conhecida ({origem})",
                            detalhe=v.get("advisoryurl", ""), correcao="Atualizar o pacote para uma versão corrigida.",
                            link=v.get("advisoryurl", ""),
                        ))
    return out


def zizmor(d) -> list[Achado]:
    mapa = {"high": "alto", "medium": "medio", "low": "baixo", "informational": "baixo", "unknown": "baixo"}
    out = []
    for f in d or []:
        locs = f.get("locations") or [{}]
        sym = (locs[0].get("symbolic") or {})
        arq = ((sym.get("key") or {}).get("Local") or {}).get("given_path") or "?"
        linha = ((locs[0].get("concrete") or {}).get("location") or {}).get("start_point", {}).get("row")
        regra = f.get("ident", "?")
        out.append(Achado(
            "zizmor", regra, f"{arq}:{(linha or 0) + 1}",
            _sev((f.get("determinations") or {}).get("severity"), mapa),
            f"Workflow: {f.get('desc') or regra} ({arq})",
            detalhe=f"Regra `{regra}`.", link=f.get("url", ""),
        ))
    return out


def actionlint(d) -> list[Achado]:
    return [Achado(
        "actionlint", e.get("kind", "?"), f"{e.get('filepath')}:{e.get('line')}", "medio",
        f"Erro no workflow {e.get('filepath')}: {e.get('message', '')[:80]}",
        detalhe=e.get("message", ""),
    ) for e in (d or [])]


def hadolint(d) -> list[Achado]:
    mapa = {"error": "alto", "warning": "medio", "info": "baixo", "style": "baixo"}
    return [Achado(
        "hadolint", e.get("code", "?"), f"{e.get('file')}:{e.get('line')}", _sev(e.get("level"), mapa),
        f"Dockerfile: {e.get('message', '')[:90]}", detalhe=e.get("message", ""),
        link=f"https://github.com/hadolint/hadolint/wiki/{e.get('code')}",
    ) for e in (d or [])]


def grype(d, imagem: str) -> list[Achado]:
    """Uma issue por imagem (lista de CVEs com correção), para não abrir dezenas de issues."""
    mapa = {"critical": "critico", "high": "alto", "medium": "medio", "low": "baixo"}
    itens, pior = [], 3
    for m in (d or {}).get("matches", []):
        v, a = m.get("vulnerability", {}), m.get("artifact", {})
        g = _sev(v.get("severity"), mapa, "baixo")
        pior = min(pior, GRAVIDADES.index(g))
        fix = ", ".join((v.get("fix") or {}).get("versions") or []) or "?"
        itens.append(f"- `{v.get('id')}` ({g}) em `{a.get('name')}` {a.get('version')} → corrigido em {fix}")
    if not itens:
        return []
    return [Achado(
        "grype", "imagem", imagem, GRAVIDADES[pior], f"Imagem Docker `{imagem}` com {len(itens)} falha(s) que já têm correção",
        detalhe="\n".join(sorted(set(itens)))[:6000],
        correcao="Atualizar a imagem (o Dependabot abre PR da versão nova) e rodar `sudo ./install.sh` na VM depois do merge.",
    )]


def zap(d, alvo: str) -> list[Achado]:
    mapa = {"3": "alto", "2": "medio", "1": "baixo", "0": "baixo"}
    out = []
    for site in (d or {}).get("site", []):
        for a in site.get("alerts", []):
            if str(a.get("riskcode")) in ("0",):
                continue
            exemplos = [i.get("uri", "") for i in (a.get("instances") or [])][:5]
            out.append(Achado(
                "zap", str(a.get("pluginid")), alvo, mapa.get(str(a.get("riskcode")), "baixo"),
                f"ZAP ({alvo}): {a.get('name') or a.get('alert')}",
                detalhe=(_limpa_html(a.get("desc", "")) + "\n\nExemplos:\n" + "\n".join(f"- {u}" for u in exemplos))[:3000],
                correcao=_limpa_html(a.get("solution", ""))[:1500],
            ))
    return out


def cabecalhos(d) -> list[Achado]:
    return [Achado(
        "cabecalhos", c["regra"], c["url"], c.get("gravidade", "medio"), c["titulo"], detalhe=c.get("detalhe", ""),
        correcao=c.get("correcao", ""),
    ) for c in (d or [])]


def _limpa_html(s: str) -> str:
    import re
    return re.sub(r"<[^>]+>", "", s or "").strip()


LEITORES = {
    "gitleaks.json": gitleaks,
    "semgrep.json": semgrep,
    "zizmor.json": zizmor,
    "actionlint.json": actionlint,
    "hadolint.json": hadolint,
    "cabecalhos.json": cabecalhos,
}


def coletar(pasta: Path) -> tuple[list[Achado], dict[str, bool]]:
    achados: list[Achado] = []
    rodou: dict[str, bool] = {}
    for arq in sorted(pasta.glob("*.json")):
        nome = arq.name
        d = _ler(pasta, nome)
        chave = nome.split("__")[0].removesuffix(".json")
        if d is None:
            rodou.setdefault(chave, False)
            continue
        if nome in LEITORES:
            achados += LEITORES[nome](d)
        elif nome.startswith("npm-audit__"):
            achados += npm_audit(d, nome.removeprefix("npm-audit__").removesuffix(".json").replace("_", "/"))
        elif nome.startswith("dotnet__"):
            achados += dotnet(d, nome.removeprefix("dotnet__").removesuffix(".json").replace("_", "/"))
        elif nome.startswith("grype__"):
            achados += grype(d, nome.removeprefix("grype__").removesuffix(".json").replace("_", "/").replace("+", ":"))
        elif nome.startswith("zap__"):
            achados += zap(d, nome.removeprefix("zap__").removesuffix(".json"))
        else:
            continue
        rodou[chave] = True
    # um id por achado (o mesmo problema em duas linhas do relatório vira um só)
    unicos = {a.id: a for a in achados}
    return sorted(unicos.values(), key=lambda a: (GRAVIDADES.index(a.gravidade), a.ferramenta, a.local)), rodou


def contagem(achados: list[Achado]) -> dict[str, int]:
    return {g: sum(1 for a in achados if a.gravidade == g) for g in GRAVIDADES}


def resumo_md(achados: list[Achado], rodou: dict[str, bool]) -> str:
    c = contagem(achados)
    linhas = ["## Segurança: resumo", "",
              f"**Crítico:** {c['critico']} · **Alto:** {c['alto']} · **Médio:** {c['medio']} · **Baixo:** {c['baixo']}", "",
              "Ferramentas: " + ", ".join(f"{k} {'ok' if v else 'NÃO RODOU'}" for k, v in sorted(rodou.items())), ""]
    if achados:
        linhas += ["| Gravidade | Ferramenta | Achado | Local |", "| --- | --- | --- | --- |"]
        for a in achados[:200]:
            linhas.append(f"| {a.gravidade} | {a.ferramenta} | {a.titulo.replace('|', '/')} | `{a.local}` |")
    return "\n".join(linhas) + "\n"


# ---------------------------------------------------------------- GitHub (issues)

class GitHub:
    def __init__(self) -> None:
        self.token = os.environ["GITHUB_TOKEN"]
        self.repo = os.environ["GITHUB_REPOSITORY"]
        self.api = os.environ.get("GITHUB_API_URL", "https://api.github.com")

    def req(self, metodo: str, caminho: str, corpo=None):
        dados = json.dumps(corpo).encode() if corpo is not None else None
        r = urllib.request.Request(f"{self.api}{caminho}", data=dados, method=metodo, headers={
            "Authorization": f"Bearer {self.token}", "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "spectra-seguranca",
        })
        try:
            with urllib.request.urlopen(r, timeout=30) as res:
                txt = res.read()
                return json.loads(txt) if txt else None
        except urllib.error.HTTPError as e:
            if e.code == 422 and caminho.endswith("/labels"):
                return None  # rótulo já existe
            raise

    def issues(self, rotulo: str) -> list[dict]:
        tudo, pagina = [], 1
        while True:
            lote = self.req("GET", f"/repos/{self.repo}/issues?labels={rotulo}&state=open&per_page=100&page={pagina}")
            tudo += [i for i in lote if "pull_request" not in i]
            if len(lote) < 100:
                return tudo
            pagina += 1

    def rotulo(self, nome: str, cor: str, desc: str) -> None:
        self.req("POST", f"/repos/{self.repo}/labels", {"name": nome, "color": cor, "description": desc})


MARCA = "<!-- seguranca-id: {} -->"


def corpo_issue(a: Achado) -> str:
    partes = [MARCA.format(a.id), f"**Ferramenta:** {a.ferramenta} · **Regra:** `{a.regra}` · **Gravidade:** {a.gravidade}",
              f"**Onde:** `{a.local}`", ""]
    if a.detalhe:
        partes += ["### O que é", a.detalhe, ""]
    if a.correcao:
        partes += ["### Como corrigir", a.correcao, ""]
    if a.link:
        partes += [f"Referência: {a.link}", ""]
    partes += ["---", "_Aberta pela rotina semanal de segurança (`.github/workflows/seguranca.yml`). "
               "Ela atualiza esta issue enquanto o achado existir e fecha sozinha quando ele sumir._"]
    return "\n".join(partes)


def sincronizar(pasta: Path) -> None:
    achados, rodou = coletar(pasta)
    gh = GitHub()
    gh.rotulo(ROTULO, "b60205", "Achado da rotina de segurança")
    gh.rotulo(ROTULO_PAINEL, "5319e7", "Painel semanal de segurança")
    for g, cor in zip(GRAVIDADES, ["7a0000", "d93f0b", "fbca04", "c5def5"]):
        gh.rotulo(g, cor, f"Gravidade {g}")

    abertas: dict[str, dict] = {}
    for i in gh.issues(ROTULO):
        corpo = i.get("body") or ""
        if "seguranca-id:" in corpo:
            abertas[corpo.split("seguranca-id:")[1].split("-->")[0].strip()] = i

    atuais = {a.id: a for a in achados if a.gravidade != "baixo"}  # baixo fica só no painel
    novas = atualizadas = fechadas = 0
    for aid, a in atuais.items():
        corpo = corpo_issue(a)
        if aid in abertas:
            i = abertas[aid]
            if (i.get("body") or "").strip() != corpo.strip():
                gh.req("PATCH", f"/repos/{gh.repo}/issues/{i['number']}", {"body": corpo, "labels": [ROTULO, a.gravidade]})
                atualizadas += 1
        elif novas < MAX_NOVAS_POR_RODADA:
            gh.req("POST", f"/repos/{gh.repo}/issues", {"title": f"[segurança] {a.titulo}"[:240], "body": corpo, "labels": [ROTULO, a.gravidade]})
            novas += 1

    for aid, i in abertas.items():
        ferramenta = ((i.get("body") or "").split("**Ferramenta:** ")[1].split(" ")[0]) if "**Ferramenta:** " in (i.get("body") or "") else ""
        if aid not in atuais and rodou.get(_chave_ferramenta(ferramenta), False):
            gh.req("POST", f"/repos/{gh.repo}/issues/{i['number']}/comments", {"body": "A rotina semanal não encontrou mais este achado. Fechando."})
            gh.req("PATCH", f"/repos/{gh.repo}/issues/{i['number']}", {"state": "closed", "state_reason": "completed"})
            fechadas += 1

    pendentes = len([a for a in atuais if a not in abertas]) - novas
    existentes = gh.issues(ROTULO_PAINEL)
    anterior = {}
    if existentes and "<!-- contagem:" in (existentes[0].get("body") or ""):
        try:
            anterior = json.loads(existentes[0]["body"].split("<!-- contagem:")[1].split("-->")[0])
        except (json.JSONDecodeError, IndexError):
            pass
    painel = painel_md(achados, rodou, novas, atualizadas, fechadas, max(pendentes, 0), anterior)
    if existentes:
        gh.req("PATCH", f"/repos/{gh.repo}/issues/{existentes[0]['number']}", {"body": painel})
    else:
        gh.req("POST", f"/repos/{gh.repo}/issues", {"title": "Painel de segurança", "body": painel, "labels": [ROTULO_PAINEL]})
    print(f"novas={novas} atualizadas={atualizadas} fechadas={fechadas} pendentes={max(pendentes, 0)}")


def _chave_ferramenta(f: str) -> str:
    return {"npm-audit": "npm-audit", "dotnet": "dotnet", "grype": "grype", "zap": "zap"}.get(f, f)


def painel_md(achados, rodou, novas, atualizadas, fechadas, pendentes, anterior: dict) -> str:
    from datetime import datetime, timezone
    c = contagem(achados)
    def seta(g):
        if g not in anterior:
            return ""
        d = c[g] - anterior[g]
        return f" ({'+' if d > 0 else ''}{d})" if d else " (=)"
    linhas = [
        f"Atualizado em {datetime.now(timezone.utc).strftime('%d/%m/%Y %H:%M')} UTC pela rotina semanal.", "",
        "| Gravidade | Achados |", "| --- | --- |",
        *[f"| {g} | {c[g]}{seta(g)} |" for g in GRAVIDADES], "",
        f"Nesta rodada: {novas} issue(s) nova(s), {atualizadas} atualizada(s), {fechadas} fechada(s)."
        + (f" {pendentes} achado(s) esperando vaga (limite de {MAX_NOVAS_POR_RODADA} issues novas por rodada)." if pendentes else ""), "",
        "**Ferramentas:** " + ", ".join(f"{k} {'✅' if v else '⚠️ não rodou'}" for k, v in sorted(rodou.items())), "",
        "Achados de gravidade **baixo** não viram issue; ficam no resumo do job (Actions → Segurança → última execução).", "",
        f"<!-- contagem: {json.dumps(c)} -->",
    ]
    return "\n".join(linhas)


def main() -> int:
    if len(sys.argv) < 3 or sys.argv[1] not in ("resumo", "issues"):
        print(__doc__)
        return 2
    pasta = Path(sys.argv[2])
    if sys.argv[1] == "issues":
        sincronizar(pasta)
        return 0
    achados, rodou = coletar(pasta)
    md = resumo_md(achados, rodou)
    print(md)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as f:
            f.write(md)
    (pasta / "achados.json").write_text(json.dumps([asdict(a) for a in achados], ensure_ascii=False, indent=1))
    if "--bloquear" in sys.argv and any(a.gravidade == "critico" for a in achados):
        print("::error::Há achado de segurança CRÍTICO (veja o resumo do job).")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
