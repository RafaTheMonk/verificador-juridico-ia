/**
 * Pipeline completa sem rede, com as fontes no estado em que estavam em
 * 01/12/2026: SCON atrás do desafio do Cloudflare e Datajud com a fila cheia
 * (429). O DJEN responde com publicações montadas para cada cenário.
 *
 * Os textos são fictícios. Só imitam o formato real das publicações.
 */

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const caso1 = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/caso1.json"), "utf-8"));
const caso2 = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/caso2.json"), "utf-8"));

const fetchOriginal = globalThis.fetch;
const ambienteOriginal = { ...process.env };
let verificar;
let lerCabecalhoStj;
let dispositivoDoTexto;

// ---------------------------------------------------------------------------
// Publicações fictícias no formato do DJEN
// ---------------------------------------------------------------------------

function publicacao({ texto, data, classe, tribunal = "STJ", numero = "00000000000000000000" }) {
  return {
    data_disponibilizacao: data,
    siglaTribunal: tribunal,
    tipoComunicacao: "Intimação",
    tipoDocumento: "DESPACHO / DECISÃO",
    nomeClasse: classe,
    nomeOrgao: "ÓRGÃO DE TESTE",
    numeroprocessocommascara: numero,
    link: "https://exemplo.invalid/publicacao",
    texto: `<p>${texto}</p>`,
  };
}

const CABECALHO_PARTES = "RELATOR : MINISTRO FULANO DE TAL RECORRENTE : PARTE A ADVOGADO : ADVOGADO A - SP000001 RECORRIDO : PARTE B";

const STJ = {
  // Caso 1: o recurso existe com UF SP, trata de previdência privada e não foi conhecido.
  1810170: [
    publicacao({
      data: "2025-03-10",
      classe: "RECURSO ESPECIAL",
      texto: `AgInt no REsp 1810170/SP (2019/0110939-9) ${CABECALHO_PARTES} DECISÃO Agravo interno contra decisão que não conheceu do recurso especial. Ante o exposto, nego provimento ao agravo interno.`,
    }),
    publicacao({
      data: "2025-02-01",
      classe: "RECURSO ESPECIAL",
      texto: `REsp 999999/RJ (2024/0000001-1) ${CABECALHO_PARTES} DECISÃO Precedente citado no corpo: REsp 1810170/SP (2019/0110939-9). Ante o exposto, dou provimento ao recurso especial.`,
    }),
    publicacao({
      data: "2025-01-20",
      classe: "RECURSO ESPECIAL",
      texto: `REsp 1810170/SP (2019/0110939-9) ${CABECALHO_PARTES} DECISÃO Trata-se de recurso especial em ação sobre previdência privada complementar contra entidade fechada. A matéria não foi debatida no acórdão recorrido, o que atrai as Súmulas 282 e 356/STF. Ante o exposto, não conheço do recurso especial. Publique-se.`,
    }),
  ],
};

const CNJ = {
  // Caso 2: processo de 1º grau extinto por desistência.
  "08156414520258100040": [
    publicacao({
      data: "2025-11-05",
      tribunal: "TJMA",
      classe: "PROCEDIMENTO COMUM CÍVEL",
      numero: "0815641-45.2025.8.10.0040",
      texto: "Processo 0815641-45.2025.8.10.0040 SENTENÇA A parte autora requereu a desistência da ação. Isso posto, homologo o pedido de desistência e julgo extinto o processo sem resolução do mérito, nos termos do art. 485, VIII, do CPC.",
    }),
  ],
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

let djenForaDoAr = false;

function fetchFalso(url) {
  const u = new URL(String(url));
  if (u.hostname === "scon.stj.jus.br") {
    return new Response("<html><script>window._cf_chl_opt={}</script>Enable JavaScript and cookies to continue</html>", { status: 403 });
  }
  if (u.hostname === "api-publica.datajud.cnj.jus.br") {
    return json({ error: { root_cause: [{ type: "es_rejected_execution_exception" }] } }, 429);
  }
  if (u.hostname === "comunicaapi.pje.jus.br") {
    if (djenForaDoAr) return json({ message: "erro" }, 500);
    const numero = u.searchParams.get("numeroProcesso");
    const texto = u.searchParams.get("texto");
    const items = numero ? CNJ[numero] || [] : STJ[texto] || [];
    return json({ status: "success", count: items.length, items });
  }
  throw new Error(`fetch inesperado: ${u.hostname}`);
}

before(async () => {
  process.env.AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "verificador-teste-"));
  delete process.env.USE_LLM_ADEQUACY;
  globalThis.fetch = async (url) => fetchFalso(url);
  ({ verificar } = await import("../src/services/verifier.js"));
  ({ lerCabecalhoStj } = await import("../src/existence/djenClient.js"));
  ({ dispositivoDoTexto } = await import("../src/content/metadataExtractor.js"));
});

after(() => {
  globalThis.fetch = fetchOriginal;
  fs.rmSync(process.env.AUDIT_DIR, { recursive: true, force: true });
  process.env = ambienteOriginal;
});

// ---------------------------------------------------------------------------
// Casos do desafio
// ---------------------------------------------------------------------------

test("caso 1 com SCON bloqueado: DJEN acha UF divergente, recurso não conhecido e tema errado", async () => {
  const r = await verificar(caso1.entrada);

  assert.equal(r.existencia.status, "EXISTE_COM_DIVERGENCIA");
  assert.equal(r.existencia.numero_real, "REsp 1810170/SP");
  assert.equal(r.existencia.fonte, "DJEN (CNJ)");
  assert.ok(r.existencia.flags.includes("UF_DIVERGENTE: citado RS, real SP"));
  assert.ok(r.existencia.flags.some((f) => f.startsWith("SCON_CLOUDFLARE")));

  // Vale a decisão do próprio REsp, não a do agravo interno mais novo.
  assert.equal(r.conteudo.dispositivo, "NAO_CONHECIDO");
  assert.ok(r.conteudo.flags.includes("SUMULA_282"));
  assert.ok(r.conteudo.flags.includes("SUMULA_356"));

  assert.equal(r.adequacao.adequacao_tematica, "INADEQUADO");
  assert.equal(r.adequacao.adequacao_dispositivo, "INUTIL");
  assert.equal(r.recomendacao, "REMOVER");
  assert.equal(r.nivel_urgencia, "CRITICO");
});

test("caso 2 com Datajud fora: DJEN acha a sentença de 1º grau extinta por desistência", async () => {
  const r = await verificar(caso2.entrada);

  assert.equal(r.existencia.status, "ENCONTRADO");
  assert.equal(r.existencia.fonte, "DJEN (CNJ)");
  assert.ok(r.existencia.flags.some((f) => f.startsWith("DATAJUD_INDISPONIVEL")));
  assert.equal(r.conteudo.dispositivo, "EXTINTO_SEM_MERITO");
  assert.equal(r.conteudo.grau, "primeiro");
  assert.equal(r.recomendacao, "REMOVER");
  assert.ok(r._meta.motivos.some((m) => /extinto/i.test(m)));
  assert.ok(r._meta.motivos.some((m) => /1º grau/i.test(m)));
});

test("recurso sem publicação no DJEN fica inconclusivo, nunca 'não existe'", async () => {
  const r = await verificar({ referencia: "REsp 1.234.567/BA", contexto: "Como decidido no REsp 1.234.567/BA." });

  assert.equal(r.existencia.status, "NAO_ENCONTRADO");
  assert.ok(r.existencia.flags.some((f) => f.startsWith("DJEN_JANELA")));
  assert.equal(r.recomendacao, "REVISAR");
});

test("SCON bloqueado e DJEN fora do ar: erro de fonte, recomendação REVISAR", async () => {
  djenForaDoAr = true;
  try {
    const r = await verificar({ referencia: "REsp 1.111.111/MG", contexto: "Conforme o REsp 1.111.111/MG." });
    assert.equal(r.existencia.status, "ERRO_SCRAPING");
    assert.ok(r.existencia.flags.some((f) => f.startsWith("AMBAS_FONTES_INDISPONIVEIS")));
    assert.equal(r.recomendacao, "REVISAR");
  } finally {
    djenForaDoAr = false;
  }
});

// ---------------------------------------------------------------------------
// Peças do DJEN
// ---------------------------------------------------------------------------

test("cabeçalho do STJ: recurso envolvente, UF e registro", () => {
  assert.deepEqual(lerCabecalhoStj("AgInt no AREsp 3330202/SP (2026/0308298-3) RELATOR", "AREsp", "3330202"), {
    envolvente: "AgInt no",
    sigla: "AREsp",
    numero: "3330202",
    uf: "SP",
    registro: "2026/0308298-3",
  });
  assert.equal(lerCabecalhoStj("AREsp 3330202/SP (2026/0308298-3)", "REsp", "3330202"), null, "AREsp não é REsp");
  assert.equal(
    lerCabecalhoStj(`REsp 999/SP (2026/0000001-1) ${CABECALHO_PARTES} DECISÃO cita o REsp 2216763/AL (2025/0190257-2)`, "REsp", "2216763"),
    null,
    "número citado no corpo não conta"
  );
});

test("resultado da decisão lido do trecho final", () => {
  const casos = {
    "O tribunal de origem negou provimento à apelação. Ante o exposto, dou provimento ao recurso especial.": "PROVIDO",
    "Ante do exposto, conheço parcialmente do recurso especial e, nessa extensão, nego-lhe provimento.": "IMPROVIDO",
    "Ante o exposto, conheço do agravo para não conhecer do recurso especial.": "NAO_CONHECIDO",
    "Pelo exposto, dou parcial provimento ao recurso.": "PARCIALMENTE_PROVIDO",
    "Diante do exposto, JULGO PARCIALMENTE PROCEDENTES os pedidos.": "PARCIALMENTE_PROCEDENTE",
    "Intime-se a parte para manifestação.": null,
  };
  for (const [texto, esperado] of Object.entries(casos)) assert.equal(dispositivoDoTexto(texto), esperado, texto);
});
