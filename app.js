const state = {
  worker: null,
  requestId: 0,
  pending: new Map(),
  manifest: null,
  lookups: null,
  lastResults: [],
};

const APP_VERSION = "7";

const els = {
  dataStatus: document.querySelector("#dataStatus"),
  form: document.querySelector("#searchForm"),
  searchButton: document.querySelector("#searchButton"),
  clearButton: document.querySelector("#clearButton"),
  resultMeta: document.querySelector("#resultMeta"),
  routeMeta: document.querySelector("#routeMeta"),
  results: document.querySelector("#results"),
  familyPanel: document.querySelector(".family-panel"),
  familyMeta: document.querySelector("#familyMeta"),
  family: document.querySelector("#family"),
};

boot();

async function boot() {
  bindEvents();

  try {
    const manifest = await fetchJson("./data/manifest.json", "no-store");
    const dataVersion = manifest.generatedAtUtc || String(manifest.totalBytes || Date.now());
    const lookups = await fetchJson(`./data/lookups.json?v=${encodeURIComponent(dataVersion)}`, "force-cache");

    state.manifest = manifest;
    state.lookups = makeLookupMaps(lookups);
    state.worker = new Worker(`./worker.js?v=${encodeURIComponent(`${dataVersion}-${APP_VERSION}`)}`);
    state.worker.addEventListener("message", handleWorkerMessage);
    await callWorker("init", { manifest });

    const size = formatBytes(manifest.totalBytes);
    els.dataStatus.textContent = `${manifest.totalPeople.toLocaleString()} persona / ${size}`;
    els.dataStatus.classList.add("ready");
    els.resultMeta.textContent = "Gati";
    els.results.textContent = "Plotëso të paktën një fushë.";
  } catch (error) {
    els.dataStatus.textContent = "Të dhënat nuk janë gjeneruar";
    els.dataStatus.classList.add("error");
    els.results.className = "error-state";
    els.results.textContent = `${error.message}. Ekzekuto eksportuesin më parë.`;
    els.searchButton.disabled = true;
  }
}

function bindEvents() {
  els.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    await runSearch();
  });

  els.clearButton.addEventListener("click", () => {
    els.form.reset();
    state.lastResults = [];
    els.resultMeta.textContent = "Gati";
    els.routeMeta.textContent = "";
    els.results.className = "results-empty";
    els.results.textContent = "Plotëso të paktën një fushë.";
    els.familyMeta.textContent = "Zgjidh një person";
    els.family.className = "family-empty";
    els.family.textContent = "Nuk është zgjedhur asnjë familje.";
  });

  els.results.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-family]");
    const row = event.target.closest("[data-person-id]");
    const id = Number((button || row)?.dataset.personId);
    if (!id) {
      return;
    }

    const person = state.lastResults.find((item) => item.id === id);
    if (person) {
      await loadFamily(person);
    }
  });
}

async function runSearch() {
  const form = new FormData(els.form);
  const filters = {
    first: clean(form.get("first")),
    last: clean(form.get("last")),
    father: clean(form.get("father")),
    mother: clean(form.get("mother")),
    birth: clean(form.get("birth")),
  };

  if (!Object.values(filters).some(Boolean)) {
    els.resultMeta.textContent = "Plotëso të paktën një fushë";
    return;
  }

  setBusy(true);
  els.resultMeta.textContent = "Duke kërkuar";
  els.routeMeta.textContent = "";

  try {
    const response = await callWorker("search", { filters, limit: 100 });
    state.lastResults = response.rows;
    renderResults(response);
  } catch (error) {
    els.results.className = "error-state";
    els.results.textContent = error.message;
    els.resultMeta.textContent = "Kërkimi dështoi";
  } finally {
    setBusy(false);
  }
}

async function loadFamily(person) {
  els.familyMeta.textContent = "Duke ngarkuar familjen";
  els.family.className = "family-empty";
  els.family.textContent = "Duke ngarkuar";
  revealFamilyPanelOnNarrowScreen();

  try {
    const response = await callWorker("family", {
      familyId: person.familyId,
      familyShard: person.familyShard,
      selectedId: person.id,
    });

    renderFamily(response.rows, person.id, person.familyId);
    revealFamilyPanelOnNarrowScreen();
  } catch (error) {
    els.family.className = "error-state";
    els.family.textContent = error.message;
    els.familyMeta.textContent = "Familja nuk u ngarkua";
    revealFamilyPanelOnNarrowScreen();
  }
}

function renderResults(response) {
  const count = response.rows.length;
  const total = Number(response.total || count);
  els.resultMeta.textContent = response.limited
    ? `Po shfaqen ${count} nga ${total.toLocaleString()} rezultate`
    : `${count} ${count === 1 ? "rezultat" : "rezultate"}`;
  els.routeMeta.textContent = `${response.route.label} / grupi ${response.route.bucket + 1}`;

  if (count === 0) {
    els.results.className = "results-empty";
    els.results.textContent = "Nuk u gjet asnjë përputhje.";
    return;
  }

  els.results.className = "";
  els.results.innerHTML = `
    <table class="results-table">
      <thead>
        <tr>
          <th>Personi</th>
          <th>Prindërit</th>
          <th>Datëlindja</th>
          <th>Vendlindja</th>
          <th>Lidhja</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${response.rows.map(renderResultRow).join("")}
      </tbody>
    </table>
  `;
}

function renderResultRow(row) {
  const relation = lookup("relations", row.relationId);
  return `
    <tr class="result-row" data-person-id="${row.id}">
      <td data-label="Personi">
        <div class="name-stack">
          <strong>${escapeHtml(joinName(row.firstName, row.lastName))}</strong>
          <span>ID ${row.id}</span>
        </div>
      </td>
      <td data-label="Prindërit">${escapeHtml(parentLine(row))}</td>
      <td data-label="Datëlindja">${escapeHtml(row.birthDate || "")}</td>
      <td data-label="Vendlindja">${escapeHtml(row.birthPlace || "")}</td>
      <td data-label="Lidhja">${escapeHtml(relation || "")}</td>
      <td>
        <button class="family-button" type="button" data-family="1" data-person-id="${row.id}">Familja</button>
      </td>
    </tr>
  `;
}

function renderFamily(rows, selectedId, familyId) {
  els.familyMeta.textContent = `Familja ${familyId || "e panjohur"} / ${rows.length} ${rows.length === 1 ? "anëtar" : "anëtarë"}`;

  if (rows.length === 0) {
    els.family.className = "family-empty";
    els.family.textContent = "Nuk u gjetën pjesëtarë të familjes.";
    return;
  }

  els.family.className = "family-list";
  els.family.innerHTML = rows.map((row) => {
    const selected = row.id === selectedId ? " selected" : "";
    const relation = lookup("relations", row.relationId);
    const sex = lookup("sexes", row.sexId);
    const city = lookup("cities", row.cityId);
    const civil = lookup("civilStatuses", row.civilStatusId);
    const nationality = lookup("nationalities", row.nationalityId);
    const spouse = joinName(row.spouseFirstName, row.spouseLastName);
    return `
      <article class="family-member${selected}">
        <div class="family-main">
          <div class="name-stack">
            <strong>${escapeHtml(joinName(row.firstName, row.lastName))}</strong>
            <span>${escapeHtml(parentLine(row))}</span>
          </div>
          <div class="relation">${escapeHtml(relation || "")}</div>
        </div>
        <div class="details-grid">
          <span>Datëlindja: ${escapeHtml(row.birthDate || "")}</span>
          <span>Vendlindja: ${escapeHtml(row.birthPlace || "")}</span>
          <span>Seksi: ${escapeHtml(sex || "")}</span>
          <span>Qyteti: ${escapeHtml(city || "")}</span>
          <span>Gjendja civile: ${escapeHtml(civil || "")}</span>
          <span>Kombësia: ${escapeHtml(nationality || "")}</span>
          <span>Regjistri: ${escapeHtml([row.registerName, row.registerNumber].filter(Boolean).join(" / "))}</span>
          <span>Fleta: ${escapeHtml(formatValue(row.sheetNumber))}</span>
          <span>Adresa: ${escapeHtml(row.address || "")}</span>
          <span>Banesa: ${escapeHtml(formatValue(row.houseNumber))}</span>
          <span>Bashkëshort/e: ${escapeHtml(spouse)}</span>
          <span>Mbiemri i mëparshëm: ${escapeHtml(row.spousePreviousLastName || "")}</span>
        </div>
      </article>
    `;
  }).join("");
}

function callWorker(type, payload = {}) {
  const id = ++state.requestId;
  return new Promise((resolve, reject) => {
    state.pending.set(id, { resolve, reject });
    state.worker.postMessage({ id, type, payload });
  });
}

function handleWorkerMessage(event) {
  const { id, ok, result, error } = event.data;
  const pending = state.pending.get(id);
  if (!pending) {
    return;
  }

  state.pending.delete(id);
  if (ok) {
    pending.resolve(result);
  } else {
    pending.reject(new Error(error || "Worker failed"));
  }
}

function lookup(kind, id) {
  if (id === null || id === undefined || !state.lookups) {
    return "";
  }

  return state.lookups[kind]?.get(Number(id)) || "";
}

function makeLookupMaps(lookups) {
  const mapList = (items) => new Map((items || []).map((item) => [Number(item.id), item.label || ""]));
  return {
    relations: mapList(lookups.relations),
    civilStatuses: mapList(lookups.civilStatuses),
    nationalities: mapList(lookups.nationalities),
    cities: mapList(lookups.cities),
    sexes: mapList(lookups.sexes),
  };
}

async function fetchJson(url, cache = "no-cache") {
  const response = await fetch(url, { cache });
  if (!response.ok) {
    throw new Error(`Mungon ${url}`);
  }

  return response.json();
}

function setBusy(value) {
  els.searchButton.disabled = value;
  els.searchButton.textContent = value ? "Duke kërkuar" : "Kërko";
}

function clean(value) {
  return String(value || "").trim();
}

function joinName(first, last) {
  return [first, last].filter(Boolean).join(" ");
}

function parentLine(row) {
  return [row.fatherName, row.motherName].filter(Boolean).join(" / ");
}

function formatValue(value) {
  return value === null || value === undefined ? "" : String(value);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) {
    return "";
  }

  const mb = bytes / 1024 / 1024;
  if (mb < 1024) {
    return `${mb.toFixed(1)} MB`;
  }

  return `${(mb / 1024).toFixed(2)} GB`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function revealFamilyPanelOnNarrowScreen() {
  if (!window.matchMedia("(max-width: 1120px)").matches) {
    return;
  }

  requestAnimationFrame(() => {
    els.familyPanel.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}
