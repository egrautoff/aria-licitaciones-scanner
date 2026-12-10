// Radar de licitaciones SECOP II para ARIA PSW.
// Consulta el dataset publico de SECOP II (datos.gov.co, Socrata p6dx-8zbt),
// filtra por las palabras clave del portafolio de ARIA y guarda data/latest.json.

const DATASET_URL = "https://www.datos.gov.co/resource/p6dx-8zbt.json";
// Los parametros de busqueda ya no viven aqui: viven en config/parametros.json,
// que se edita desde el tablero sin tocar codigo. Este script solo los lee.
// Nada se perdio en la mudanza --- son exactamente las mismas reglas.
import { readFileSync } from "node:fs";
const CFG = JSON.parse(readFileSync(new URL("../config/parametros.json", import.meta.url), "utf8"));

const WINDOW_DAYS = CFG.ventana_dias;
const DESTACADO_VALOR_MIN = CFG.destacado_valor_min;
const EXPLORATORIO_VALOR_MIN = CFG.exploratorio_valor_min;
const EXPLORATORIO_MAX_ITEMS = CFG.exploratorio_max_items;
const UNSPSC_FAMILIAS = CFG.unspsc.familias;
const UNSPSC_VALOR_MIN = CFG.unspsc.valor_min;
const SEEN_RETENTION_DAYS = CFG.retencion_registro_dias;
const BROAD_TERMS = CFG.terminos_amplios;

// El archivo usa nombres en espanol porque lo edita gente, no solo el script.
const RULES = CFG.reglas.map((r) => ({
  group: r.grupo,
  ...(r.cualquiera ? { any: r.cualquiera } : { all: r.todas }),
  ...(r.debil ? { weak: true } : {}),
  // Piso de valor propio de la regla: para frases muy comunes ("inteligencia
  // artificial") que sin piso traen cursos, capacitaciones y contratos de
  // persona natural. Un proceso sin valor publicado no pasa el piso.
  ...(r.valor_min ? { valorMin: r.valor_min } : {}),
}));
const SECOP_ATRASO_AVISO_HORAS = CFG.secop_atraso_aviso_horas || 84;

// Entidades que ARIA sigue de cerca (config/entidades.json, las mismas de la
// pestana Planes). Sus procesos de TI entran al radar aunque no usen las
// palabras clave: la mayoria contrata por regimen especial con redacciones que
// las reglas no tocan (Fiduprevisora: 167 procesos en 60 dias, 5 en el radar).
const ENT = JSON.parse(readFileSync(new URL("../config/entidades.json", import.meta.url), "utf8"));
const SEGUIDAS = ENT.entidades.filter((e) => e.nit);
const SEGUIDA_GRUPO = "Entidad seguida";

function norm(s) {
  return (s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

function hasPhrase(normalizedText, phrase) {
  const p = norm(phrase);
  if (p.length <= 4) {
    return new RegExp(`\\b${p}\\b`, "i").test(normalizedText);
  }
  return normalizedText.includes(p);
}

function matchRules(text, valor) {
  const t = norm(text);
  const matched = [];
  for (const rule of RULES) {
    if (rule.valorMin && !((valor || 0) >= rule.valorMin)) continue;
    const hit = rule.any
      ? rule.any.some((p) => hasPhrase(t, p))
      : rule.all.every((p) => hasPhrase(t, p));
    if (hit) {
      const kw = rule.any ? rule.any.find((p) => hasPhrase(t, p)) : rule.all.join(" + ");
      matched.push({ group: rule.group, keyword: kw, weak: !!rule.weak });
    }
  }
  return matched;
}

function uniqueSearchTerms() {
  const terms = new Set();
  for (const rule of RULES) {
    for (const p of rule.any || rule.all) terms.add(p);
  }
  return [...terms];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The dataset has ~5k new processes/day, so a plain date-window scan would need
// tens of thousands of rows. Instead we run one $q full-text search per keyword
// (which SECOP indexes) and merge the results — far fewer rows, same coverage,
// since the exact-phrase / AND logic re-checks every candidate locally.
async function fetchByTerms(terms) {
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const sinceStr = since.toISOString().slice(0, 19);
  const byId = new Map();

  for (const term of terms) {
    const params = new URLSearchParams({
      "$where": `fecha_de_publicacion_del >= '${sinceStr}'`,
      "$q": term,
      "$order": "fecha_de_publicacion_del DESC",
      "$limit": "500",
    });
    const res = await fetch(`${DATASET_URL}?${params.toString()}`);
    if (!res.ok) {
      console.warn(`Aviso: busqueda "${term}" fallo con ${res.status}, se omite.`);
      continue;
    }
    const rows = await res.json();
    for (const row of rows) {
      const id = row.id_del_proceso || row.referencia_del_proceso;
      if (id) byId.set(id, row);
    }
    await sleep(250);
  }

  return byId;
}

// Busqueda por codigo, no por texto: complementa a fetchByTerms, que solo ve
// procesos cuya redaccion contiene alguna de las frases buscadas.
async function fetchByUnspsc() {
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);
  const sinceStr = since.toISOString().slice(0, 19);
  const byId = new Map();

  for (const fam of UNSPSC_FAMILIAS) {
    const params = new URLSearchParams({
      "$where":
        `fecha_de_publicacion_del >= '${sinceStr}'` +
        ` AND starts_with(codigo_principal_de_categoria,'${fam.prefijo}')` +
        ` AND precio_base >= ${UNSPSC_VALOR_MIN}`,
      "$order": "precio_base DESC",
      "$limit": "500",
    });
    const res = await fetch(`${DATASET_URL}?${params.toString()}`);
    if (!res.ok) {
      console.warn(`Aviso: busqueda UNSPSC ${fam.prefijo} fallo con ${res.status}, se omite.`);
      continue;
    }
    for (const row of await res.json()) {
      const id = row.id_del_proceso || row.referencia_del_proceso;
      if (id && !byId.has(id)) byId.set(id, { row, fam });
    }
    await sleep(250);
  }
  return byId;
}

// Hasta donde llegan los datos abiertos de SECOP II. El dataset se carga con 2
// a 3 dias de atraso frente a lo que ya esta publicado en SECOP, y a veces
// mas (fines de semana). Sin esta cifra el radar se ve igual de normal con
// datos de hace una semana: todas las corridas terminan sin error.
// fecha_de_publicacion_del viene en hora de Bogota, sin zona.
async function fetchCorteSecop() {
  try {
    const res = await fetch(`${DATASET_URL}?$select=max(fecha_de_publicacion_del) as corte`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const [fila] = await res.json();
    const corte = fila && fila.corte ? fila.corte : null;
    if (!corte) return { secop_corte: null, secop_atraso_horas: null, secop_atrasado: false };
    const corteMs = Date.parse(`${corte.slice(0, 19)}-05:00`);
    const horas = Math.round((Date.now() - corteMs) / 3600000);
    return {
      secop_corte: corte.slice(0, 19),
      secop_atraso_horas: horas,
      secop_atrasado: horas > SECOP_ATRASO_AVISO_HORAS,
      secop_atraso_aviso_horas: SECOP_ATRASO_AVISO_HORAS,
    };
  } catch (err) {
    console.warn(`Aviso: no se pudo consultar el corte de SECOP (${err.message}).`);
    return { secop_corte: null, secop_atraso_horas: null, secop_atrasado: false };
  }
}

// Misma definicion de "TI" que los planes de compra (mercado.mjs).
function esTI(row) {
  const t = norm(`${row.nombre_del_procedimiento || ""} ${row.descripci_n_del_procedimiento || ""}`);
  if (matchRules(t, row.precio_base ? Number(row.precio_base) : 0).length) return true;
  const codigo = String(row.codigo_principal_de_categoria || "").replace(/\D/g, "");
  if (ENT.unspsc_ti.some((p) => codigo.startsWith(p))) return true;
  return ENT.palabras_ti.some((p) => hasPhrase(t, p));
}

// El NIT a veces llega con el digito de verificacion pegado: se compara por prefijo.
function entidadSeguida(row) {
  const nit = String(row.nit_entidad || "");
  return SEGUIDAS.find((e) => nit.startsWith(e.nit) && nit.length <= e.nit.length + 1) || null;
}

// Todos los procesos de las entidades seguidas en la ventana: unos 1.300 en 15
// dias, una sola consulta.
async function fetchSeguidas() {
  if (!SEGUIDAS.length) return [];
  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 19);
  const params = new URLSearchParams({
    "$where": `fecha_de_publicacion_del >= '${since}' AND (${SEGUIDAS.map((e) => `starts_with(nit_entidad,'${e.nit}')`).join(" OR ")})`,
    "$order": "fecha_de_publicacion_del DESC",
    "$limit": "10000",
  });
  try {
    const res = await fetch(`${DATASET_URL}?${params.toString()}`, { signal: AbortSignal.timeout(240000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } catch (err) {
    console.warn(`Aviso: no se pudieron traer los procesos de las entidades seguidas (${err.message}).`);
    return [];
  }
}

function toItem(row, matched) {
  const valor = row.precio_base ? Number(row.precio_base) : null;
  const hasStrongMatch = matched.some((m) => !m.weak);
  return {
    id_proceso: row.id_del_proceso || row.referencia_del_proceso || null,
    fuente: "SECOP II",
    entidad: row.entidad || null,
    unspsc: row.codigo_principal_de_categoria || null,
    // Llave para llegar a los documentos del proceso: el dataset de archivos
    // (dmgg-8hin) los identifica por este id y no por id_del_proceso.
    id_portafolio: row.id_del_portafolio || null,
    // Fecha limite para presentar oferta.
    fecha_cierre: row.fecha_de_recepcion_de || null,
    // Si el proceso esta dividido en lotes, cada lote suele exigir codigos
    // distintos y compararlos en bloque no significa nada.
    lotes: row.numero_de_lotes ? Number(row.numero_de_lotes) : 0,
    fecha_publicacion: row.fecha_de_publicacion_del || null,
    descripcion: row.descripci_n_del_procedimiento || row.nombre_del_procedimiento || null,
    valor,
    estado: row.estado_del_procedimiento || row.estado_resumen || null,
    modalidad: row.modalidad_de_contratacion || null,
    url: row.urlproceso && row.urlproceso.url ? row.urlproceso.url : null,
    matched_groups: [...new Set(matched.map((m) => m.group))],
    matched_keywords: matched.map((m) => m.keyword),
    destacado: !!(valor && valor >= DESTACADO_VALOR_MIN && hasStrongMatch),
  };
}

function matchBroadTerms(text) {
  const t = norm(text);
  return BROAD_TERMS.filter((term) => hasPhrase(t, term));
}

function toExploratorioItem(row, broadKeywords) {
  return {
    id_proceso: row.id_del_proceso || row.referencia_del_proceso || null,
    fuente: "SECOP II",
    entidad: row.entidad || null,
    unspsc: row.codigo_principal_de_categoria || null,
    // Llave para llegar a los documentos del proceso: el dataset de archivos
    // (dmgg-8hin) los identifica por este id y no por id_del_proceso.
    id_portafolio: row.id_del_portafolio || null,
    // Fecha limite para presentar oferta.
    fecha_cierre: row.fecha_de_recepcion_de || null,
    // Si el proceso esta dividido en lotes, cada lote suele exigir codigos
    // distintos y compararlos en bloque no significa nada.
    lotes: row.numero_de_lotes ? Number(row.numero_de_lotes) : 0,
    fecha_publicacion: row.fecha_de_publicacion_del || null,
    descripcion: row.descripci_n_del_procedimiento || row.nombre_del_procedimiento || null,
    valor: row.precio_base ? Number(row.precio_base) : null,
    estado: row.estado_del_procedimiento || row.estado_resumen || null,
    modalidad: row.modalidad_de_contratacion || null,
    url: row.urlproceso && row.urlproceso.url ? row.urlproceso.url : null,
    matched_broad_keywords: broadKeywords,
  };
}

// Las fechas se etiquetan en hora de Bogota, no UTC: quien consulta el radar
// esta en Colombia y "nuevos hoy" debe coincidir con su dia calendario.
function bogotaDay(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function diasEntre(desdeDia, hastaDia) {
  const ms = Date.parse(`${hastaDia}T00:00:00Z`) - Date.parse(`${desdeDia}T00:00:00Z`);
  if (!Number.isFinite(ms)) return 1;
  return Math.max(1, Math.round(ms / 86400000) + 1);
}

async function leerJson(fs, url) {
  try {
    return JSON.parse(await fs.readFile(url, "utf8"));
  } catch {
    return null;
  }
}

// La primera corrida no tiene registro. En vez de marcar como nuevos los ~45
// procesos ya vigentes, se siembra el registro con el latest.json anterior.
async function cargarRegistro(fs, dataDir, hoy) {
  const registro = await leerJson(fs, new URL("seen.json", dataDir));
  if (registro && registro.procesos) return registro;

  const previo = await leerJson(fs, new URL("latest.json", dataDir));
  const procesos = {};
  if (previo) {
    const dia = previo.generated_at ? bogotaDay(new Date(previo.generated_at)) : hoy;
    for (const it of [...(previo.items || []), ...(previo.candidatos_exploratorios || [])]) {
      if (it.id_proceso) procesos[it.id_proceso] = { primera_vez: dia, ultima_vez: dia, sembrado: true };
    }
  }
  return { actualizado: null, procesos };
}

function aplicarHistorial(lista, registro, hoy) {
  let nuevos = 0;
  for (const it of lista) {
    if (!it.id_proceso) continue;
    const previo = registro.procesos[it.id_proceso];
    const primera = previo ? previo.primera_vez : hoy;
    // Un proceso sembrado al crear el registro ya estaba en el radar antes de
    // que existiera el historial: no se puede declarar nuevo aunque su
    // primera_vez coincida con hoy.
    const sembrado = !!(previo && previo.sembrado);
    registro.procesos[it.id_proceso] = sembrado
      ? { primera_vez: primera, ultima_vez: hoy, sembrado: true }
      : { primera_vez: primera, ultima_vez: hoy };
    it.primera_vez_visto = primera;
    it.dias_en_radar = diasEntre(primera, hoy);
    it.es_nuevo = primera === hoy && !sembrado;
    if (it.es_nuevo) nuevos++;
  }
  return nuevos;
}

async function main() {
  const corte = await fetchCorteSecop();
  const coreById = await fetchByTerms(uniqueSearchTerms());
  const seen = new Set();
  const items = [];

  for (const row of coreById.values()) {
    const id = row.id_del_proceso || row.referencia_del_proceso;
    if (!id || seen.has(id)) continue;

    const text = `${row.nombre_del_procedimiento || ""} ${row.descripci_n_del_procedimiento || ""}`;
    const matched = matchRules(text, row.precio_base ? Number(row.precio_base) : 0);
    if (matched.length === 0) continue;

    seen.add(id);
    items.push(toItem(row, matched));
  }

  // Segunda pasada: por codigo UNSPSC. Se marcan debiles a proposito --- estar en
  // la familia correcta hace que valga la pena mirarlo, no que sea prioritario,
  // asi que por si solo no puede convertir un proceso en "destacado".
  const porUnspsc = await fetchByUnspsc();
  for (const { row, fam } of porUnspsc.values()) {
    const id = row.id_del_proceso || row.referencia_del_proceso;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push(toItem(row, [{ group: "Codigo UNSPSC", keyword: fam.nombre, weak: true }]));
  }

  // Tercera pasada: entidades seguidas. Lo que ya entro se etiqueta; lo demas
  // entra si es de TI y pasa el piso (los sondeos de mercado, sin piso).
  const filasSeguidas = await fetchSeguidas();
  const porId = new Map(items.map((it) => [it.id_proceso, it]));
  let seguidasNuevas = 0;
  for (const row of filasSeguidas) {
    const id = row.id_del_proceso || row.referencia_del_proceso;
    const e = entidadSeguida(row);
    if (!id || !e) continue;
    const ya = porId.get(id);
    if (ya) {
      if (!ya.matched_groups.includes(SEGUIDA_GRUPO)) ya.matched_groups.push(SEGUIDA_GRUPO);
      ya.entidad_seguida = e.nombre;
      continue;
    }
    const valor = row.precio_base ? Number(row.precio_base) : 0;
    // Si toca una regla y la busqueda por texto no lo trajo, entra con sus grupos.
    const reglas = matchRules(`${row.nombre_del_procedimiento || ""} ${row.descripci_n_del_procedimiento || ""}`, valor);
    if (!reglas.length) {
      if (!esTI(row)) continue;
      const rfi = /solicitud de informaci/i.test(row.modalidad_de_contratacion || "");
      if (!rfi && valor < (ENT.procesos_valor_min || 0)) continue;
    }
    const it = toItem(row, [...reglas, { group: SEGUIDA_GRUPO, keyword: e.nombre, weak: true }]);
    it.entidad_seguida = e.nombre;
    seen.add(id);
    porId.set(id, it);
    items.push(it);
    seguidasNuevas++;
  }

  items.sort((a, b) => (b.fecha_publicacion || "").localeCompare(a.fecha_publicacion || ""));

  // Segunda red, mas amplia: procesos que NO calzaron con RULES pero tocan
  // temas adyacentes al portafolio de ARIA (BI, datos, transformacion digital,
  // arquitectura empresarial...). Sin juzgar todavia — eso lo hace la rutina
  // diaria con criterio, aqui solo se acota el universo.
  const broadById = await fetchByTerms(BROAD_TERMS);
  const exploratorios = [];
  const seenExploratorio = new Set();
  for (const row of broadById.values()) {
    const id = row.id_del_proceso || row.referencia_del_proceso;
    if (!id || seen.has(id) || seenExploratorio.has(id)) continue;

    const text = `${row.nombre_del_procedimiento || ""} ${row.descripci_n_del_procedimiento || ""}`;
    const broadKeywords = matchBroadTerms(text);
    if (broadKeywords.length === 0) continue;

    const valor = row.precio_base ? Number(row.precio_base) : 0;
    if (valor < EXPLORATORIO_VALOR_MIN) continue;

    seenExploratorio.add(id);
    exploratorios.push(toExploratorioItem(row, broadKeywords));
  }
  exploratorios.sort((a, b) => (b.valor || 0) - (a.valor || 0));
  const candidatos_exploratorios = exploratorios.slice(0, EXPLORATORIO_MAX_ITEMS);

  const fs = await import("node:fs/promises");
  const dataDir = new URL("../data/", import.meta.url);
  await fs.mkdir(dataDir, { recursive: true });

  const hoy = bogotaDay();
  const registro = await cargarRegistro(fs, dataDir, hoy);
  const total_nuevos = aplicarHistorial(items, registro, hoy);
  aplicarHistorial(candidatos_exploratorios, registro, hoy);

  const output = {
    generated_at: new Date().toISOString(),
    dia: hoy,
    window_days: WINDOW_DAYS,
    source_dataset: "datos.gov.co / p6dx-8zbt (SECOP II)",
    ...corte,
    total_scanned: coreById.size + broadById.size + porUnspsc.size + filasSeguidas.length,
    total_matched: items.length,
    total_destacados: items.filter((it) => it.destacado).length,
    total_nuevos,
    items,
    candidatos_exploratorios,
    parametros: CFG,
  };

  await fs.writeFile(new URL("latest.json", dataDir), JSON.stringify(output, null, 2));

  // El registro solo conserva procesos vistos dentro de la ventana de retencion,
  // asi seen.json no crece sin limite.
  const limiteRegistro = Date.parse(`${hoy}T00:00:00Z`) - SEEN_RETENTION_DAYS * 86400000;
  registro.procesos = Object.fromEntries(
    Object.entries(registro.procesos).filter(
      ([, v]) => Date.parse(`${v.ultima_vez}T00:00:00Z`) >= limiteRegistro,
    ),
  );
  registro.actualizado = output.generated_at;
  await fs.writeFile(new URL("seen.json", dataDir), JSON.stringify(registro, null, 2));

  console.log(
    `Datos de SECOP hasta ${corte.secop_corte || "?"} (hora Colombia), ${corte.secop_atraso_horas ?? "?"} h de atraso` +
      (corte.secop_atrasado ? " --- MAS DE LO NORMAL" : ""),
  );
  console.log(
    `Escaneados: ${output.total_scanned} | Coinciden: ${items.length} (${total_nuevos} nuevos) | Exploratorios: ${candidatos_exploratorios.length}` +
      ` | Entidades seguidas: ${filasSeguidas.length} procesos, ${seguidasNuevas} de TI sumados`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
