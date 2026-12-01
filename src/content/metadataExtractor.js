/**
 * Normaliza metadados de processo a partir de diferentes fontes
 * (Datajud / SCON) para um formato único consumido pela camada de adequação.
 */

import { flagsFromMovimentos, inferirDispositivo } from "./tpuFlags.js";

/**
 * @typedef {Object} ConteudoProcesso
 * @property {string|null} assuntoReal   - assunto(s) CNJ concatenados
 * @property {string[]}    assuntos      - lista de assuntos por nome
 * @property {string|null} dispositivo   - PROVIDO | IMPROVIDO | NAO_CONHECIDO | EXTINTO_SEM_MERITO | null
 * @property {"primeiro"|"superior"|"segundo"|null} grau
 * @property {string|null} tribunal
 * @property {string|null} orgaoJulgador
 * @property {string|null} relator
 * @property {string|null} dataJulgamento
 * @property {string[]}    flags
 * @property {string|null} ementa
 */

/**
 * Extrai a data de julgamento dos movimentos TPU.
 * Prioriza código 848 (acórdão publicado), 900 (sentença), depois provimentos.
 * Fallback: dataHoraUltimaAtualizacao do processo.
 */
function extrairDataJulgamento(doc) {
  const CODIGOS_JULGAMENTO = new Set([848, 900, 219, 220, 221, 196]);
  const movimentos = Array.isArray(doc.movimentos) ? doc.movimentos : [];
  const candidatos = movimentos
    .filter(m => CODIGOS_JULGAMENTO.has(Number(m.codigo)) && m.dataHora)
    .sort((a, b) => new Date(b.dataHora) - new Date(a.dataHora));
  return candidatos[0]?.dataHora || doc.dataHoraUltimaAtualizacao || null;
}

function mapearGrau(grauDatajud) {
  if (!grauDatajud) return null;
  const g = String(grauDatajud).toUpperCase();
  if (g === "G1" || g === "1") return "primeiro";
  if (g === "G2" || g === "2") return "segundo";
  if (g === "GS" || g === "S") return "superior";
  return null;
}

export function extrairDoDatajud(doc, parseResult) {
  if (!doc) return null;

  const assuntos = (doc.assuntos || []).map((a) => a.nome).filter(Boolean);
  const { flags: tpuFlagsList, detalhes } = flagsFromMovimentos(doc.movimentos);

  const dispositivo = inferirDispositivo(tpuFlagsList);
  const grau = mapearGrau(doc.grau);

  // Heurística adicional: processos com vara != 0000 são 1º grau
  const ehPrimeiroGrau = parseResult?.componentes?.vara && parseResult.componentes.vara !== "0000";
  const grauFinal = grau || (ehPrimeiroGrau ? "primeiro" : null);

  return {
    assuntoReal: assuntos.length ? assuntos.join(" | ") : null,
    assuntos,
    dispositivo,
    grau: grauFinal,
    tribunal: doc.tribunal || parseResult?.tribunalInferido || null,
    orgaoJulgador: doc.orgaoJulgador?.nome || null,
    relator: null, // Datajud público raramente expõe relator - viria do SCON
    dataJulgamento: extrairDataJulgamento(doc),
    dataAjuizamento: doc.dataAjuizamento || null,
    numeroProcesso: doc.numeroProcesso || null,
    flags: tpuFlagsList,
    tpuDetalhes: detalhes,
    ementa: null,
    fonte: "Datajud (CNJ)",
  };
}

export function extrairDoScon(resultadoScon, parseResult) {
  if (!resultadoScon || !resultadoScon.resultados?.length) return null;

  // Pega o primeiro (mais relevante) - o SCON já ordena por relevância
  const r = resultadoScon.resultados[0];

  const flags = [];
  if (r.acordao && /n[aã]o\s+conhec/i.test(r.acordao)) flags.push("NAO_CONHECIDO");
  if (r.acordao && /prejudicad/i.test(r.acordao)) flags.push("PREJUDICADO");
  if (r.acordao && /s[uú]mula\s*282/i.test(r.acordao)) flags.push("SUMULA_282");
  if (r.acordao && /s[uú]mula\s*356/i.test(r.acordao)) flags.push("SUMULA_356");
  if (r.ementa) {
    if (/previd[eê]ncia\s+privada/i.test(r.ementa)) flags.push("TEMA_PREVIDENCIA_PRIVADA");
    if (/taxa\s+de\s+conveni[eê]ncia/i.test(r.ementa)) flags.push("TEMA_TAXA_CONVENIENCIA");
  }

  return {
    assuntoReal: r.ementa?.slice(0, 180) || null,
    assuntos: r.ementa ? [r.ementa.slice(0, 180)] : [],
    classeProcessual: r.classe || null,
    dispositivo: flags.includes("NAO_CONHECIDO") ? "NAO_CONHECIDO" : null,
    grau: "superior",
    tribunal: "STJ",
    orgaoJulgador: r.orgao || null,
    relator: r.relator || null,
    dataJulgamento: r.dataJulg || null,
    dataPublicacao: r.dataPub || null,
    numeroProcesso: r.processo || parseResult?.referenciaNormalizada || null,
    flags,
    ementa: r.ementa || null,
    fonte: "STJ SCON",
  };
}

// ---------------------------------------------------------------------------
// DJEN (Diário de Justiça Eletrônico Nacional)
// ---------------------------------------------------------------------------

/**
 * Resultado da decisão a partir do texto publicado. Olha só o trecho final
 * (depois do último "ante o exposto" e afins), porque o relatório costuma
 * repetir o que o tribunal de origem decidiu.
 */
const DISPOSITIVOS_TEXTO = [
  ["NAO_CONHECIDO", /n[ãa]o\s+conhe[çc]o|n[ãa]o\s+conhecer\s+d|recurso\s+(?:especial\s+)?n[ãa]o\s+conhecido/i],
  ["EXTINTO_SEM_MERITO", /sem\s+resolu[çc][ãa]o\s+d[oe]\s+m[ée]rito|homologo[^.]{0,80}desist[êe]ncia/i],
  ["PREJUDICADO", /julgo\s+prejudicad|(?:fica|resta|est[áa])\s+prejudicad/i],
  ["PARCIALMENTE_PROVIDO", /d(?:ou|ar)(?:\s*-?\s*lhes?)?\s+parcial\s+provimento|parcialmente\s+provid/i],
  ["IMPROVIDO", /neg(?:o|ar|ou|a-se)(?:\s*-?\s*lhes?)?\s+provimento|desprovid/i],
  ["PROVIDO", /d(?:ou|ar)(?:\s*-?\s*lhes?)?\s+provimento|recurso\s+(?:especial\s+)?provido/i],
  ["PARCIALMENTE_PROCEDENTE", /julgo\s+parcialmente\s+procedente/i],
  ["IMPROCEDENTE", /julgo\s+improcedente/i],
  ["PROCEDENTE", /julgo\s+procedente/i],
];

const MARCA_DISPOSITIVO = /(?:ante|diante|pelo|em\s+face|em\s+vista)\s+(?:d?[oa]\s+)?exposto|isso\s+posto|posto\s+isso|do\s+exposto/gi;

export function trechoDispositivo(texto) {
  const t = String(texto || "");
  let ultimo = -1;
  for (const m of t.matchAll(MARCA_DISPOSITIVO)) ultimo = m.index;
  return ultimo >= 0 ? t.slice(ultimo) : t.slice(Math.floor(t.length * 0.6));
}

export function dispositivoDoTexto(texto) {
  const trecho = trechoDispositivo(texto);
  for (const [valor, rx] of DISPOSITIVOS_TEXTO) if (rx.test(trecho)) return valor;
  return null;
}

/** Súmulas aplicadas. Só a segunda metade: no relatório elas aparecem como argumento das partes. */
function sumulasDoTexto(texto) {
  const flags = new Set();
  const t = String(texto || "");
  for (const m of t.slice(Math.floor(t.length / 2)).matchAll(/s[úu]mulas?\s+(?:n[º°o.]*\s*)?((?:\d{1,3}\s*(?:,|e|\/[A-Z]{3})?\s*)+)/gi)) {
    for (const n of m[1].match(/\d{1,3}/g) || []) flags.add(`SUMULA_${n}`);
  }
  return [...flags];
}

/** Corpo da decisão, sem o cabeçalho com partes e advogados. */
function corpoDaDecisao(texto) {
  const t = String(texto || "");
  const m = t.match(/\b(DECIS[ÃA]O|EMENTA|AC[ÓO]RD[ÃA]O|SENTEN[ÇC]A|DESPACHO)\b/);
  return m ? t.slice(m.index) : t;
}

/** Assunto curto: a ementa da origem quando a decisão a transcreve. */
function assuntoDoTexto(texto) {
  const corpo = corpoDaDecisao(texto);
  const m = corpo.match(/ementad[oa]\s*(?:\([^)]{0,40}\))?\s*:\s*/i);
  if (!m) return null;
  return corpo.slice(m.index + m[0].length, m.index + m[0].length + 220).trim();
}

/**
 * @param {Array} itens - publicações normalizadas pelo djenClient, mais novas primeiro
 * @param {Object} parseResult
 * @param {"STJ"|"CNJ"} origem
 */
export function extrairDoDjen(itens, parseResult, origem) {
  if (!itens?.length) return null;

  // A decisão que vale é a mais recente com resultado. No STJ, a do próprio
  // recurso vem antes da de um AgInt ou EDcl em cima dele.
  const comResultado = itens
    .map((item) => ({ item, dispositivo: dispositivoDoTexto(item.texto) }))
    .filter((x) => x.dispositivo);
  const escolhida =
    comResultado.find((x) => origem === "STJ" && !x.item.cabecalho?.envolvente) ||
    comResultado[0] ||
    { item: itens[0], dispositivo: null };

  const { item, dispositivo } = escolhida;
  const texto = item.texto;
  const flags = [];
  if (dispositivo === "NAO_CONHECIDO") flags.push("NAO_CONHECIDO");
  if (dispositivo === "EXTINTO_SEM_MERITO") flags.push("EXTINTO_SEM_MERITO");
  if (dispositivo === "PREJUDICADO") flags.push("PREJUDICADO");
  if (item.cabecalho?.envolvente) flags.push(`DECISAO_EM_${item.cabecalho.envolvente.split(/\s+/)[0].toUpperCase()}`);
  flags.push(...sumulasDoTexto(texto));
  if (/previd[êe]ncia\s+(?:privada|complementar)/i.test(texto)) flags.push("TEMA_PREVIDENCIA_PRIVADA");
  if (/taxa\s+de\s+conveni[êe]ncia/i.test(texto)) flags.push("TEMA_TAXA_CONVENIENCIA");

  const ehPrimeiroGrau = parseResult?.componentes?.vara && parseResult.componentes.vara !== "0000";
  const grau = origem === "STJ" ? "superior" : ehPrimeiroGrau ? "primeiro" : null;
  const ementa = corpoDaDecisao(texto).slice(0, 1200);

  return {
    // Sem nome de parte na resposta: assunto vem da ementa transcrita ou da classe.
    assuntoReal: assuntoDoTexto(texto) || item.classe || null,
    assuntos: [assuntoDoTexto(texto), item.classe].filter(Boolean),
    classeProcessual: item.classe || null,
    dispositivo,
    grau,
    tribunal: item.tribunal || parseResult?.tribunalInferido || null,
    orgaoJulgador: item.orgao || null,
    relator: texto.match(/RELATORA?\s*:\s*(MINISTR[OA]\s+[A-ZÀ-Ü ]+?)\s+(?=[A-Z]+\s*:)/)?.[1]?.trim() || null,
    dataJulgamento: null,
    dataPublicacao: item.data,
    numeroProcesso: item.numeroProcesso,
    flags,
    ementa,
    fonte: "DJEN (CNJ)",
    publicacoes: itens.length,
  };
}
