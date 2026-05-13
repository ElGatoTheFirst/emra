importScripts("./vendor/sql-wasm.js");

const SQL_READY = initSqlJs({
  locateFile: (file) => new URL(`./vendor/${file}`, self.location.href).toString(),
});

const state = {
  manifest: null,
  dataVersion: "",
  cache: new Map(),
};

self.addEventListener("message", async (event) => {
  const { id, type, payload } = event.data;
  try {
    let result;
    if (type === "init") {
      state.manifest = payload.manifest;
      state.dataVersion = payload.manifest?.generatedAtUtc || String(payload.manifest?.totalBytes || Date.now());
      result = { ok: true };
    } else if (type === "search") {
      result = await search(payload.filters, payload.limit || 100);
    } else if (type === "family") {
      result = await family(payload.familyId, payload.familyShard);
    } else {
      throw new Error(`Mesazh i panjohur për worker: ${type}`);
    }

    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error.message || String(error) });
  }
});

async function search(filters, limit) {
  ensureManifest();
  const normalized = normalizeFilters(filters);
  const active = getActiveFilters(normalized);
  const route = chooseRoute(active);
  if (!route) {
    throw new Error("Plotëso të paktën një fushë kërkimi.");
  }

  const routeCap = active.length === 1 ? limit : 0;
  const routeResult = await queryIndex(route, routeCap);
  let total = active.length === 1 ? await countIndex(route) : 0;
  const familyShardById = new Map(routeResult.rows.map((row) => [row.id, row.familyShard]));
  let ids = routeResult.rows.map((row) => row.id);

  for (const field of active) {
    if (field.key === route.key) {
      continue;
    }

    const matches = await queryIndex(field, 0);
    const allowed = new Set(matches.rows.map((row) => row.id));
    ids = ids.filter((id) => allowed.has(id));
    if (ids.length === 0) {
      break;
    }
  }

  if (active.length > 1) {
    total = ids.length;
  }

  const picked = ids.slice(0, limit).map((id) => ({
    id,
    familyShard: familyShardById.get(id),
  }));
  const rows = await loadPeopleByIds(picked);
  return {
    rows,
    total,
    limited: total > rows.length,
    route,
  };
}

async function family(familyId, familyShard) {
  ensureManifest();
  if (familyShard === null || familyShard === undefined || Number.isNaN(Number(familyShard))) {
    throw new Error("Rezultati i zgjedhur nuk ka skedar familjeje.");
  }

  const dbPath = `families/${String(Number(familyShard)).padStart(2, "0")}.db`;
  const db = await loadDb(dbPath);
  const rows = queryRows(db, `
    ${personSelectSql()}
    WHERE family_id = ?
    ORDER BY relation_id, birth_date, id
  `, [familyId]);

  return { rows };
}

async function queryIndex(field, cap) {
  const dbPath = `search/${field.key}/${String(field.bucket).padStart(2, "0")}.db`;
  const db = await loadDb(dbPath);
  const { where, params } = indexWhere(field);

  const limitSql = cap > 0 ? "LIMIT ?" : "";
  const queryParams = cap > 0 ? [...params, cap] : params;
  const rows = queryRows(db, `
    SELECT id, family_shard AS familyShard
    FROM search_idx
    WHERE ${where}
    ORDER BY value, id
    ${limitSql}
  `, queryParams);

  return {
    rows,
    limited: false,
  };
}

async function countIndex(field) {
  const dbPath = `search/${field.key}/${String(field.bucket).padStart(2, "0")}.db`;
  const db = await loadDb(dbPath);
  const { where, params } = indexWhere(field);
  const rows = queryRows(db, `
    SELECT COUNT(*) AS total
    FROM search_idx
    WHERE ${where}
  `, params);
  return Number(rows[0]?.total || 0);
}

function indexWhere(field) {
  const params = [];
  let where;

  if (field.key === "birth") {
    where = "value = ?";
    params.push(field.value);
  } else {
    where = "value >= ? AND value < ?";
    params.push(field.value, nextPrefix(field.value));
  }

  return { where, params };
}

async function loadPeopleByIds(pairs) {
  const valid = pairs.filter((pair) => pair && Number.isFinite(Number(pair.id)) && Number.isFinite(Number(pair.familyShard)));
  if (valid.length === 0) {
    return [];
  }

  const byShard = new Map();
  for (const pair of valid) {
    const shard = Number(pair.familyShard);
    if (!byShard.has(shard)) {
      byShard.set(shard, []);
    }

    byShard.get(shard).push(Number(pair.id));
  }

  const shardJobs = Array.from(byShard, ([shard, ids]) => async () => {
    const db = await loadDb(`families/${String(shard).padStart(2, "0")}.db`);
    const placeholders = ids.map(() => "?").join(", ");
    return queryRows(db, `
      ${personSelectSql()}
      WHERE id IN (${placeholders})
    `, ids).map((row) => ({ ...row, familyShard: shard }));
  });

  const rows = (await runWithConcurrency(shardJobs, 4)).flat();

  return rows.sort(comparePeople);
}

async function runWithConcurrency(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;

  async function worker() {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  }

  const workers = Array.from({ length: Math.min(limit, jobs.length) }, worker);
  await Promise.all(workers);
  return results;
}

function personSelectSql() {
  return `
    SELECT
      id,
      family_id AS familyId,
      register_name AS registerName,
      register_number AS registerNumber,
      sheet_number AS sheetNumber,
      address,
      house_number AS houseNumber,
      first_name AS firstName,
      last_name AS lastName,
      father_name AS fatherName,
      mother_name AS motherName,
      sex_id AS sexId,
      relation_id AS relationId,
      birth_date AS birthDate,
      birth_place AS birthPlace,
      city_id AS cityId,
      civil_status_id AS civilStatusId,
      nationality_id AS nationalityId,
      spouse_first_name AS spouseFirstName,
      spouse_last_name AS spouseLastName,
      spouse_previous_last_name AS spousePreviousLastName
    FROM person
  `;
}

async function loadDb(path) {
  const cached = state.cache.get(path);
  if (cached) {
    cached.lastUsed = performance.now();
    return cached.db;
  }

  const SQL = await SQL_READY;
  const url = new URL(`./data/${path}`, self.location.href);
  url.searchParams.set("v", state.dataVersion);
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) {
    throw new Error(`Mungon skedari i të dhënave: ${path}`);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  const db = new SQL.Database(bytes);
  state.cache.set(path, { db, lastUsed: performance.now() });
  evictCache();
  return db;
}

function evictCache() {
  const maxOpen = 8;
  while (state.cache.size > maxOpen) {
    let oldestKey = null;
    let oldest = Infinity;
    for (const [key, entry] of state.cache) {
      if (entry.lastUsed < oldest) {
        oldest = entry.lastUsed;
        oldestKey = key;
      }
    }

    if (!oldestKey) {
      return;
    }

    state.cache.get(oldestKey).db.close();
    state.cache.delete(oldestKey);
  }
}

function queryRows(db, sql, params) {
  const statement = db.prepare(sql);
  const rows = [];
  try {
    statement.bind(params);
    while (statement.step()) {
      rows.push(statement.getAsObject());
    }
  } finally {
    statement.free();
  }

  return rows;
}

function getActiveFilters(filters) {
  const candidates = [];
  if (filters.birth && /^\d{4}-\d{2}-\d{2}$/.test(filters.birth)) {
    candidates.push({
      key: "birth",
      label: "Datëlindja",
      value: filters.birth,
      bucket: birthBucket(filters.birth),
      score: 10000,
    });
  }

  for (const field of [
    ["last", "Mbiemri", filters.last, 80],
    ["first", "Emri", filters.first, 74],
    ["mother", "Amësia", filters.mother, 68],
    ["father", "Atësia", filters.father, 64],
  ]) {
    const [key, label, value, weight] = field;
    if (value) {
      candidates.push({
        key,
        label,
        value,
        bucket: textBucket(value),
        score: value.length * 20 + weight,
      });
    }
  }

  return candidates;
}

function chooseRoute(candidates) {
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function normalizeFilters(filters) {
  return {
    first: normalizeText(filters.first),
    last: normalizeText(filters.last),
    father: normalizeText(filters.father),
    mother: normalizeText(filters.mother),
    birth: String(filters.birth || "").trim(),
  };
}

function nextPrefix(prefix) {
  const chars = Array.from(prefix);
  const last = chars.pop();
  if (!last) {
    return "\uffff";
  }

  chars.push(String.fromCodePoint(last.codePointAt(0) + 1));
  return chars.join("");
}

function comparePeople(a, b) {
  return String(a.lastName || "").localeCompare(String(b.lastName || "")) ||
    String(a.firstName || "").localeCompare(String(b.firstName || "")) ||
    String(a.birthDate || "").localeCompare(String(b.birthDate || "")) ||
    Number(a.id || 0) - Number(b.id || 0);
}

function textBucket(value) {
  const buckets = state.manifest.searchBuckets;
  if (!value) {
    return 0;
  }

  const code = value.charCodeAt(0);
  if (code >= 65 && code <= 90) {
    return Math.max(0, Math.min(buckets - 1, Math.floor(((code - 65) * buckets) / 26)));
  }

  return stableHash(value) % buckets;
}

function birthBucket(value) {
  const year = Number(String(value || "").slice(0, 4));
  if (!Number.isFinite(year)) {
    return 0;
  }

  return Math.abs(year) % state.manifest.searchBuckets;
}

function stableHash(value) {
  let hash = 2166136261;
  for (const char of value) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }

  return hash >>> 0;
}

function normalizeText(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }

  let out = "";
  let lastWasSpace = false;
  for (const char of raw.normalize("NFC")) {
    const upper = char.toUpperCase();
    if (/[\p{L}\p{N}]/u.test(upper)) {
      out += upper;
      lastWasSpace = false;
    } else if (/[\s\-'\u2019.]/u.test(upper)) {
      if (!lastWasSpace && out.length > 0) {
        out += " ";
        lastWasSpace = true;
      }
    }
  }

  return out.trim();
}

function ensureManifest() {
  if (!state.manifest) {
    throw new Error("Manifesti i të dhënave nuk është ngarkuar.");
  }
}
