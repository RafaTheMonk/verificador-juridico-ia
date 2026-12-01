/**
 * Service — orquestrador principal da pipeline.
 *
 * Fluxo:
 *   L0 parse → decide fonte → L1 existência → L2 conteúdo → L3 adequação → recomendação → auditoria
 */

import { parseReferencia } from "../parser/index.js";
import { buscarProcessoPorNumero } from "../existence/datajudClient.js";
import { buscarAcordaoPorNumero } from "../existence/sconClient.js";
import { buscarPorProcesso, buscarRecursoStj, DJEN_STJ_DESDE } from "../existence/djenClient.js";
import { extrairDoDatajud, extrairDoScon, extrairDoDjen } from "../content/metadataExtractor.js";
import { avaliarAdequacaoCompleta } from "../adequacy/index.js";
import { recomendar } from "../recommendation/engine.js";
import { criarRegistro, persistirRegistro } from "../audit/auditTrail.js";

// Cache em memória simples (invalida a cada cold start em serverless — comportamento correto)
const cache = new Map();
const CACHE_MAX = 200;

function cacheKey(parse) {
  return `${parse.tipo}:${parse.referenciaNormalizada}`;
}

function cachePut(k, v) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(k, { v, at: Date.now() });
}

/**
 * Recurso do STJ pelo DJEN. Preenche `existencia` e devolve o conteúdo (ou null).
 * Sem publicação no DJEN não prova que o recurso não existe: o STJ só publica
 * lá desde dezembro de 2024.
 */
async function verificarStjNoDjen(parse, existencia) {
  let dn;
  try {
    dn = await buscarRecursoStj(parse.recurso);
  } catch (e) {
    dn = { ok: false, erro: e.message };
  }

  if (dn.encontrado) {
    const c = dn.cabecalho;
    const ufCitada = parse.recurso.uf;
    existencia.fonte = "DJEN (CNJ)";
    existencia.url_fonte = dn.itens[0].link || dn.url;
    existencia.numero_real = `${c.sigla} ${c.numero}/${c.uf}`;
    if (ufCitada && ufCitada !== c.uf) {
      existencia.status = "EXISTE_COM_DIVERGENCIA";
      existencia.flags.push(`UF_DIVERGENTE: citado ${ufCitada}, real ${c.uf}`);
    } else {
      existencia.status = "ENCONTRADO";
    }
    return extrairDoDjen(dn.itens, parse, "STJ");
  }

  existencia.fonte = "STJ SCON + DJEN (CNJ)";
  if (!dn.ok) {
    existencia.status = "ERRO_SCRAPING";
    existencia.flags.push(`AMBAS_FONTES_INDISPONIVEIS: SCON bloqueado, DJEN ${dn.erro}`);
  } else {
    existencia.status = "NAO_ENCONTRADO";
    existencia.url_fonte = dn.url;
    existencia.flags.push(
      `DJEN_JANELA: recurso sem publicação no DJEN, onde o STJ publica desde ${DJEN_STJ_DESDE}. Recurso mais antigo não aparece lá.`
    );
  }
  return null;
}

export async function verificar({ referencia, contexto }) {
  if (!referencia || typeof referencia !== "string") {
    throw new Error("Campo 'referencia' é obrigatório e deve ser string.");
  }
  if (!contexto || typeof contexto !== "string") {
    throw new Error("Campo 'contexto' é obrigatório e deve ser string.");
  }

  // =========================================================================
  // L0 — Parsing local
  // =========================================================================
  const parse = parseReferencia(referencia);
  const dvInvalido = parse.dv && parse.dv.valido === false;

  // =========================================================================
  // L1 — Existência (+ L2 conteúdo na mesma chamada quando possível)
  // =========================================================================
  const existencia = {
    status: "DESCONHECIDO",
    numero_real: null,
    fonte: null,
    url_fonte: null,
    flags: [],
  };

  let conteudo = null;
  const ck = cacheKey(parse);
  const cached = cache.get(ck);

  if (dvInvalido) {
    existencia.status = "FORMATO_INVALIDO";
    existencia.fonte = "local";
    existencia.flags.push(...parse.flags);
  } else if (cached) {
    Object.assign(existencia, cached.v.existencia);
    conteudo = cached.v.conteudo;
  } else if (parse.tipo === "CNJ" && parse.siglaDatajud) {
    let dj = null;
    let djErro = null;
    try {
      dj = await buscarProcessoPorNumero(parse.siglaDatajud, parse.referenciaNormalizada);
      if (dj.erro) djErro = dj.erro;
    } catch (e) {
      djErro = e.message;
    }

    if (dj?.encontrado) {
      conteudo = extrairDoDatajud(dj.doc, parse);
      existencia.status = "ENCONTRADO";
      existencia.numero_real = conteudo?.numeroProcesso || parse.referenciaNormalizada;
      existencia.fonte = "Datajud (CNJ)";
      existencia.url_fonte = dj.url;
    } else {
      // Datajud fora do ar ou sem o processo: o DJEN traz as publicações dele.
      existencia.flags.push(djErro ? `DATAJUD_INDISPONIVEL: ${djErro}` : "NAO_LOCALIZADO_DATAJUD");
      let dn = null;
      let dnErro = null;
      try {
        dn = await buscarPorProcesso(parse.referenciaNormalizada);
        if (!dn.ok) dnErro = dn.erro;
      } catch (e) {
        dnErro = e.message;
      }

      if (dn?.encontrado) {
        conteudo = extrairDoDjen(dn.itens, parse, "CNJ");
        existencia.status = "ENCONTRADO";
        existencia.numero_real = parse.referenciaNormalizada;
        existencia.fonte = "DJEN (CNJ)";
        existencia.url_fonte = dn.url;
      } else if (djErro || dnErro) {
        existencia.status = "ERRO_FONTE";
        existencia.fonte = "Datajud + DJEN (CNJ)";
        existencia.flags.push(`ERRO: Datajud ${djErro || "sem resultado"}, DJEN ${dnErro || "sem resultado"}`);
      } else {
        existencia.status = "NAO_ENCONTRADO";
        existencia.fonte = "Datajud + DJEN (CNJ)";
        existencia.url_fonte = dj?.url || null;
        existencia.flags.push("NAO_LOCALIZADO_DJEN");
      }
    }
  } else if (parse.tipo === "TRIBUNAL_SUPERIOR" && parse.tribunalInferido === "STJ") {
    let r = null;
    try {
      r = await buscarAcordaoPorNumero(parse.recurso.numero);
    } catch (e) {
      existencia.flags.push(`SCON_ERRO: ${e.message}`);
    }

    if (r?.encontrado) {
      existencia.fonte = "STJ SCON";
      existencia.url_fonte = r.url;
      conteudo = extrairDoScon(r, parse);

      const ufCitada = parse.recurso.uf;
      const ufReal = (() => {
        const raw = r.resultados?.[0]?.raw || "";
        const m = raw.match(/\/([A-Z]{2})\b/);
        return m ? m[1] : null;
      })();

      if (ufCitada && ufReal && ufCitada !== ufReal) {
        existencia.status = "EXISTE_COM_DIVERGENCIA";
        existencia.numero_real = `${parse.recurso.sigla} ${parse.recurso.numero}/${ufReal}`;
        existencia.flags.push(`UF_DIVERGENTE: citado ${ufCitada}, real ${ufReal}`);
      } else {
        existencia.status = "ENCONTRADO";
        existencia.numero_real = parse.referenciaNormalizada;
      }
    } else if (r && !r.bloqueadoCloudflare && !r.erroScraping && !r.erro) {
      // SCON respondeu e não achou nada
      existencia.status = "NAO_ENCONTRADO";
      existencia.fonte = "STJ SCON";
      existencia.url_fonte = r.url;
    } else {
      // SCON bloqueado, fora do ar ou com HTML novo: o DJEN traz as publicações do STJ.
      if (r?.bloqueadoCloudflare) existencia.flags.push("SCON_CLOUDFLARE: SCON exige verificação de navegador, consultando o DJEN");
      else if (r?.erroScraping) existencia.flags.push("SCON_HTML_MUDOU: consultando o DJEN");
      else if (r?.erro) existencia.flags.push(`SCON_ERRO: ${r.erro}`);
      conteudo = await verificarStjNoDjen(parse, existencia);
    }
  } else {
    existencia.status = "FONTE_NAO_COBERTA";
    existencia.flags.push(
      `Tipo ${parse.tipo} / tribunal ${parse.tribunalInferido || "?"} sem cobertura na Camada 1.`
    );
  }

  for (const f of parse.flags) if (!existencia.flags.includes(f)) existencia.flags.push(f);

  // =========================================================================
  // L3 — Adequação contextual
  // =========================================================================
  const adequacao = await avaliarAdequacaoCompleta({
    contexto,
    conteudo,
    parseResult: parse,
    existencia,
  });

  // =========================================================================
  // Recomendação final
  // =========================================================================
  const rec = recomendar({ existencia, conteudo, adequacao, parseResult: parse });

  // =========================================================================
  // Auditoria
  // =========================================================================
  const auditoria = criarRegistro({ referencia, parse, existencia, conteudo, adequacao, rec });
  persistirRegistro(auditoria);

  // Falha de fonte não entra no cache: a próxima consulta tenta de novo.
  if (!["ERRO_FONTE", "ERRO_SCRAPING"].includes(existencia.status)) {
    cachePut(ck, { existencia, conteudo });
  }

  return {
    referencia_normalizada: parse.referenciaNormalizada,
    tribunal_inferido: parse.tribunalInferido,

    existencia: {
      status: existencia.status,
      numero_real: existencia.numero_real,
      fonte: existencia.fonte,
      url_fonte: existencia.url_fonte,
      flags: existencia.flags,
    },

    conteudo: {
      assunto_real: conteudo?.assuntoReal || null,
      dispositivo: conteudo?.dispositivo || "DESCONHECIDO",
      grau: conteudo?.grau || null,
      tema_repetitivo: null,
      flags: conteudo?.flags || [],
    },

    adequacao: {
      tese_inferida_na_peticao: adequacao.tese_inferida_na_peticao,
      adequacao_tematica: adequacao.adequacao_tematica,
      adequacao_dispositivo: adequacao.adequacao_dispositivo,
      peso_precedencial: adequacao.peso_precedencial,
      justificativa: adequacao.justificativa,
    },

    recomendacao: rec.recomendacao,
    nivel_urgencia: rec.nivel_urgencia,

    _meta: {
      metodo_adequacao: adequacao.metodo,
      motivos: rec.motivos,
      parser: { tipo: parse.tipo, flags: parse.flags, dv: parse.dv },
    },

    _auditoria: auditoria,
  };
}
