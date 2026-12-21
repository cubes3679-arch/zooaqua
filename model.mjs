export const sources = {
  records: 'zoo_animal_records',
  facility_visits: 'zoo_facility_visits',
  missed_records: 'zoo_missed_records',
  wild_records: 'zoo_wild_records',
};

export const ranks = { group: '大分類', order: '目', family: '科', genus: '属' };
export const types = ['動物園', '水族館'];
export const normalizeName = value => String(value ?? '').normalize('NFKC').trim();
export function normalizeSearchName(value) {
  return normalizeName(value).toLowerCase()
    .replace(/[ぁ-ゖ]/g, character => String.fromCharCode(character.charCodeAt(0) + 0x60))
    .replaceAll('日本', 'ニホン')
    .replaceAll('カルフォルニア', 'カリフォルニア');
}

export const key = (...parts) => JSON.stringify(parts);

// 表記ゆれ・別名は表示時にこの名前へまとめる。元の記録は消さない。
export const aliases = { 'ピグミーゴート': 'ヤギ（ピグミーゴート）', 'ホルスタイン': 'ウシ（ホルスタイン）', 'ホンドフクロウ': 'フクロウ', 'テンジクネズミ（モルモット）': 'モルモット', 'モルモット（テンジクネズミ）': 'モルモット', 'アミメキリン': 'キリン', 'オグロプレーリードッグ': 'プレーリードッグ', 'レッサーパンダ': 'シセンレッサーパンダ', 'ハリスホーク': 'モモアカノスリ' };
export const canonicalName = value => {
  const name = normalizeName(value);
  return aliases[name] ?? name;
};
// 検索では別名でも引けるようにする（例: ハリスホーク → モモアカノスリ）。
export function matchesSearch(name, search) {
  if (!search) return true;
  if (normalizeSearchName(name).includes(search)) return true;
  return Object.entries(aliases).some(([alias, canonical]) =>
    canonical === name && normalizeSearchName(alias).includes(search));
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  }
  return value;
}

export function legacyRows(snapshot) {
  return Object.entries(sources).flatMap(([collection, storageKey]) => {
    const local = snapshot.local?.[storageKey];
    const cloud = snapshot.cloud?.[collection];
    return [local, cloud].flatMap(rows => Object.values(rows ?? {}).map(value => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('旧記録の形式を確認できませんでした。');
      }
      const record = canonical(value);
      return { id: key('legacy', collection, record), kind: 'legacy', collection, record };
    }));
  });
}

function oldObservations(record) {
  if (record.visits && typeof record.visits === 'object') return Object.values(record.visits);
  const names = record.facilityNames ?? (record.facilityName ? [record.facilityName] : []);
  const dates = record.visitDates ?? (record.visitDate ? [record.visitDate] : []);
  if (names.length <= 1 || dates.length <= 1) {
    return Array.from({ length: Math.max(names.length, dates.length) }, (_, i) => ({
      facilityName: names[i] ?? names[0],
      visitDate: dates[i] ?? dates[0],
      facilityType: record.facilityType,
      notes: record.notes,
    }));
  }
  return [];
}

const fillMap = (map, id, create) => {
  if (!map.has(id)) map.set(id, create());
  return map.get(id);
};
const addValue = (values, value) => {
  if (value && !values.includes(value)) values.push(value);
};

export function project(entries) {
  const animals = new Map();
  const facilities = new Map();
  const visits = new Map();
  const unresolved = [];
  const animal = rawName => { const name = aliases[normalizeName(rawName)] ?? rawName; return fillMap(animals, normalizeName(name), () => ({
    id: normalizeName(name), name, taxonomy: {}, variants: {}, observations: new Map(), photo: null,
  })); };
  const facility = (name, type) => {
    const item = fillMap(facilities, normalizeName(name), () => ({
      id: normalizeName(name), name, types: [], notes: [], visits: new Map(),
    }));
    addValue(item.types, type);
    return item;
  };
  function visit(record) {
    const place = facility(record.facilityName, record.facilityType);
    const date = record.visitDate ?? '';
    const id = key(place.id, date);
    const item = fillMap(visits, id, () => ({
      id, facility: place, date, notes: [], animals: new Map(), missed: new Map(),
    }));
    place.visits.set(id, item);
    return item;
  }
  function observe(item, record) {
    const session = visit(record);
    const observation = fillMap(item.observations, session.id, () => ({ visit: session, notes: [] }));
    addValue(observation.notes, record.notes);
    session.animals.set(item.id, item);
  }
  function miss(record) {
    const session = visit(record);
    const name = aliases[normalizeName(record.animalName)] ?? record.animalName;
    const id = normalizeName(name);
    const item = fillMap(session.missed, id, () => ({ name, notes: [], labels: [] }));
    addValue(item.notes, record.notes);
    addValue(item.labels, [record.order, record.family].filter(Boolean).join(' / '));
  }

  const legacyEntries = entries.filter(item => item.kind === 'legacy');
  const latestRecords = new Map();
  for (const entry of legacyEntries) {
    if (entry.collection !== 'records') continue;
    const prev = latestRecords.get(entry.record.id);
    if (!prev || String(entry.record.updatedAt ?? '') >= String(prev.record.updatedAt ?? '')) latestRecords.set(entry.record.id, entry);
  }
  for (const entry of legacyEntries.filter(item => item.collection !== 'records' || String(item.record.updatedAt ?? '') >= String(latestRecords.get(item.record.id).record.updatedAt ?? ''))) {
    const { collection, record } = entry;
    if (collection === 'records') {
      const item = animal(record.animalName);
      for (const field of Object.keys(ranks)) {
        item.variants[field] ??= [];
        addValue(item.variants[field], record[field] === 'クジラ偶蹄目' ? '偶蹄目' : record[field]);
      }
      const observations = oldObservations(record);
      observations.forEach(row => observe(item, row));
      if (!observations.length && (record.facilityNames?.length || record.visitDates?.length)) {
        unresolved.push(record);
      }
    }
    if (collection === 'facility_visits') {
      const place = facility(record.facilityName, record.facilityType);
      addValue(place.notes, record.notes);
      const dates = Object.values(record.visitDates ?? (record.visitDate ? [record.visitDate] : []));
      for (const visitDate of dates) visit({ ...record, visitDate });
    }
    if (collection === 'missed_records') miss(record);
  }
  for (const item of animals.values()) {
    for (const [field, values] of Object.entries(item.variants)) {
      if (values.length === 1) item.taxonomy[field] = values[0];
    }
  }
  for (const entry of entries.filter(item => item.kind !== 'legacy').sort((a, b) => a.id.localeCompare(b.id))) {
    if (entry.kind === 'visit') addValue(visit(entry).notes, entry.notes);
    if (entry.kind === 'missed') miss(entry);
    if (entry.kind === 'observation') observe(animal(entry.animalName), entry);
    if (entry.kind === 'species') {
      const item = animal(entry.animalName);
      Object.assign(item.taxonomy, entry.taxonomy);
    }
    if (entry.kind === 'photo') animal(entry.animalName).photo = entry.photo;
  }
  for (const session of visits.values()) for (const id of session.animals.keys()) session.missed.delete(id);
  return { animals, facilities, visits, unresolved };
}

export const ordered = observations =>
  [...observations.values()].sort((a, b) => (a.visit.date || '9999').localeCompare(b.visit.date || '9999'));

// 登録済み生き物の名前変更。観察・分類・写真・見られなかった記録・旧記録の
// すべてで名前を書き換えた新しいエントリと、消すべき旧IDを返す。
// 元のエントリ自体は変更しない。訪問履歴（visit / facility_visits）は触らない。
export function renameEntries(entries, oldName, newName) {
  const from = canonicalName(oldName);
  const to = normalizeName(newName);
  if (!to) throw new Error('名前を入力してください。');
  if (canonicalName(to) !== to) {
    throw new Error(`「${to}」は「${canonicalName(to)}」としてまとめられている名前です。「${canonicalName(to)}」と入力してください。`);
  }
  if (to === from) return { changed: [], removeIds: [] };
  const referencedName = entry => entry.kind === 'legacy' ? entry.record?.animalName : entry.animalName;
  // 変更先の名前で既に別の生き物が登録されていたら、勝手に統合しない。
  // 見られなかった記録だけにある名前への変更は許可する（その記録も新しい名前に寄る）。
  const conflict = entries.some(entry => {
    if (entry.kind === 'missed' || entry.collection === 'missed_records') return false;
    const name = referencedName(entry);
    return name && canonicalName(name) === to;
  });
  if (conflict) throw new Error(`「${to}」は既に別の生き物として登録されています。統合はできないので、別の名前にしてください。`);
  const changed = [];
  const removeIds = [];
  for (const entry of entries) {
    const name = referencedName(entry);
    if (!name || canonicalName(name) !== from) continue;
    let updated;
    if (entry.kind === 'legacy') {
      const record = canonical({ ...entry.record, animalName: to });
      updated = { ...entry, record, id: key('legacy', entry.collection, record) };
    } else if (entry.kind === 'photo') {
      updated = { ...entry, animalName: to, id: key('photo', normalizeName(to)) };
    } else if (entry.kind === 'species') {
      updated = { ...entry, animalName: to };
    } else {
      // observation / missed: IDの作り方は storage.mjs の operation() と同じにする。
      updated = {
        ...entry,
        animalName: to,
        id: key(entry.kind, normalizeName(entry.facilityName), entry.facilityType, entry.visitDate, to, entry.notes),
      };
    }
    if (updated.id !== entry.id) removeIds.push(entry.id);
    changed.push(updated);
  }
  // 別名の記録同士が同じIDに寄った場合は1件にまとめる。
  const deduplicated = [...new Map(changed.map(entry => [entry.id, entry])).values()];
  const keptIds = new Set(deduplicated.map(entry => entry.id));
  return { changed: deduplicated, removeIds: removeIds.filter(id => !keptIds.has(id)) };
}

export function missingTaxonomy(animal, offered) {
  return Object.fromEntries(Object.keys(ranks)
    .filter(field => !animal.taxonomy[field] && (animal.variants[field]?.length ?? 0) <= 1)
    .map(field => [field, offered[field]])
    .filter(([, value]) => value));
}

const backupKinds = new Set(['species', 'legacy', 'photo', 'visit', 'missed', 'observation']);
const isRecord = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim().length > 0;
const isOptionalText = value => value === undefined || value === null || typeof value === 'string';

function validBackupEntry(entry) {
  if (!isRecord(entry) || !isText(entry.id) || !backupKinds.has(entry.kind)) return false;
  if (entry.kind === 'legacy') {
    return Object.hasOwn(sources, entry.collection) && isRecord(entry.record);
  }
  if (entry.kind === 'species') {
    return isText(entry.animalName) && isRecord(entry.taxonomy)
      && Object.values(entry.taxonomy).every(isOptionalText);
  }
  // photo: null は「写真を削除した」記録として保存される。
  if (entry.kind === 'photo') return isText(entry.animalName) && (isText(entry.photo) || entry.photo === null);
  if (!isText(entry.facilityName) || !types.includes(entry.facilityType)
    || !isText(entry.visitDate) || !isOptionalText(entry.notes)) return false;
  return entry.kind === 'visit' || isText(entry.animalName);
}

export function parseBackup(value) {
  if (!isRecord(value) || value.format !== 'zooaqua-field-guide' || value.version !== 2
    || !Array.isArray(value.entries) || !value.entries.every(validBackupEntry)) {
    throw new Error('生き物記録帳のJSONバックアップとして確認できませんでした。');
  }
  const entries = [...new Map(value.entries.map(entry => [entry.id, entry])).values()];
  // Reject data that the current projection cannot read before anything is stored.
  project(entries);
  return entries;
}

export function backupSummary(existing, imported) {
  const current = new Map(existing.map(entry => [entry.id, JSON.stringify(canonical(entry))]));
  const summary = { total: imported.length, added: 0, updated: 0, unchanged: 0, missed: 0 };
  for (const entry of imported) {
    if (entry.kind === 'missed') summary.missed++;
    const previous = current.get(entry.id);
    if (previous === undefined) summary.added++;
    else if (previous === JSON.stringify(canonical(entry))) summary.unchanged++;
    else summary.updated++;
  }
  return summary;
}
