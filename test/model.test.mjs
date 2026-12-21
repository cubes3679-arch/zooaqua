import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { backupSummary, canonicalName, key, legacyRows, matchesSearch, editVisitEntries, normalizeName, normalizeSearchName, ordered, parseBackup, project, renameEntries, sources } from '../model.mjs';
import { nameCandidates } from '../recognition.mjs';
import { operation } from '../storage.mjs';

test('preserves distinct source content and deduplicates views on repeat migrations', () => {
  const first = { animalName: 'イルカ', order: '旧分類', visits: [{ facilityName: '水族館A', visitDate: '2026-02-01', notes: '端末の備考' }] };
  const other = { ...first, order: '別分類', visits: [{ ...first.visits[0], notes: 'クラウドの備考' }] };
  const input = {
    local: { zoo_animal_records: [first], zoo_wild_records: [{ id: '1', notes: '野生記録' }] },
    cloud: {
      records: { first: other },
      facility_visits: [{ facilityName: '水族館A', facilityType: '水族館', visitDates: ['2026-02-01', '2026-02-02'], notes: '施設の備考' }],
    },
  };
  const rows = legacyRows(input);
  const deduplicated = new Map([...rows, ...legacyRows(input)].map(entry => [entry.id, entry]));
  assert.equal(deduplicated.size, 4);
  const view = project([...deduplicated.values()]);
  const animal = view.animals.get('イルカ');
  assert.equal(animal.observations.size, 1);
  assert.deepEqual(ordered(animal.observations)[0].notes, ['端末の備考', 'クラウドの備考']);
  assert.equal(animal.taxonomy.order, undefined);
  assert.deepEqual(animal.variants.order, ['旧分類', '別分類']);
  assert.deepEqual(view.facilities.get('水族館A').notes, ['施設の備考']);
  assert.deepEqual(view.visits.get(key('水族館A', '2026-02-01')).notes, []);
  assert.equal(view.visits.size, 2);
  assert.equal(rows.find(entry => entry.collection === 'wild_records').record.notes, '野生記録');
});

test('never guesses the pairing of multiple old facilities and dates', () => {
  const record = { animalName: 'イルカ', facilityNames: ['A', 'B'], visitDates: ['2026-01-01', '2026-05-01'], notes: '旧備考' };
  const view = project(legacyRows({ local: { zoo_animal_records: [record] } }));
  assert.deepEqual(view.unresolved, [record]);
  assert.equal(view.visits.size, 0);
});

test('new visits are idempotent while distinct notes and revisit dates remain visible', () => {
  const fields = { facilityName: '水族館A', facilityType: '水族館', visitDate: '2026-06-05' };
  const observation = { ...fields, animalName: 'イルカ', notes: '観察の備考' };
  const first = operation('observation', observation);
  assert.equal(first.id, operation('observation', observation).id);
  const view = project([
    first,
    operation('observation', { ...observation, visitDate: '2026-06-06' }),
    operation('visit', { ...fields, notes: '訪問の備考' }),
    operation('missed', { ...fields, animalName: 'アザラシ' }),
  ]);
  assert.equal(view.animals.size, 1);
  assert.equal(view.visits.size, 2);
  const visit = view.visits.get(key('水族館A', '2026-06-05'));
  assert.deepEqual(visit.notes, ['訪問の備考']);
  assert(visit.missed.has('アザラシ'));
  assert.deepEqual(ordered(view.animals.get('イルカ').observations).map(row => row.visit.date), ['2026-06-05', '2026-06-06']);
});

test('extracts Japanese sign name candidates', () => {
  assert.deepEqual(nameCandidates('和名：ホッキョクグマ\nUrsus maritimus\nレッドリスト\nホッキョクグマ'), ['ホッキョクグマ']);
});

test('compares original records and history against a private backup', { skip: !process.env.ZOOAQUA_BACKUP }, () => {
  const backup = JSON.parse(readFileSync(process.env.ZOOAQUA_BACKUP, 'utf8'));
  const rows = legacyRows(backup);
  const index = new Map(rows.map(entry => [entry.id, entry]));
  assert.equal(new Set([...index.keys(), ...legacyRows(backup).map(entry => entry.id)]).size, index.size);
  const view = project([...index.values()]);
  let observations = 0;
  for (const [collection, storageKey] of Object.entries(sources)) {
    for (const input of [backup.local?.[storageKey], backup.cloud?.[collection]]) {
      for (const record of Object.values(input ?? {})) {
        const [row] = legacyRows({ cloud: { [collection]: [record] } });
        assert.deepEqual(index.get(row.id)?.record, record);
        if (collection === 'records') {
          const animal = view.animals.get(normalizeName(record.animalName));
          for (const history of Object.values(record.visits ?? {})) {
            observations++;
            const observation = animal.observations.get(key(normalizeName(history.facilityName), history.visitDate ?? ''));
            assert(observation);
            if (history.notes) assert(observation.notes.includes(history.notes));
          }
        }
        if (collection === 'facility_visits') {
          const facility = view.facilities.get(normalizeName(record.facilityName));
          if (record.notes) assert(facility.notes.includes(record.notes));
          for (const date of Object.values(record.visitDates ?? [])) assert(facility.visits.has(key(facility.id, date)));
        }
      }
    }
  }
  assert(observations >= [...view.animals.values()].reduce((sum, animal) => sum + animal.observations.size, 0));
});

test('validates JSON backups, including missed entries, before import', () => {
  const missed = operation('missed', {
    facilityName: '水族館A', facilityType: '水族館', visitDate: '2026-06-05', animalName: 'アザラシ', notes: '',
  });
  const species = { id: 'species-1', kind: 'species', animalName: 'イルカ', taxonomy: { group: '哺乳類' } };
  const backup = { format: 'zooaqua-field-guide', version: 2, exportedAt: '2026-06-05T00:00:00.000Z', entries: [missed, species, missed] };
  const imported = parseBackup(backup);
  assert.equal(imported.length, 2);
  assert(project(imported).visits.get(key('水族館A', '2026-06-05')).missed.has('アザラシ'));
  assert.deepEqual(backupSummary([species, { ...missed, notes: '旧備考' }], imported), {
    total: 2, added: 0, updated: 1, unchanged: 1, missed: 1,
  });
  for (const invalid of [
    null,
    { ...backup, format: 'other' },
    { ...backup, version: 1 },
    { ...backup, entries: [{ id: 'x', kind: 'unknown' }] },
    { ...backup, entries: [{ ...missed, facilityType: '植物園' }] },
    { ...backup, entries: [{ id: 'x', kind: 'legacy', collection: 'unknown', record: {} }] },
  ]) assert.throws(() => parseBackup(invalid), /確認できませんでした/);
});

test('renames a creature across observations, taxonomy, photo, missed and legacy records', () => {
  const fields = { facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05' };
  const entries = [
    operation('visit', { ...fields, notes: '訪問の備考' }),
    operation('observation', { ...fields, animalName: 'ハリスホーク', notes: '観察の備考' }),
    operation('missed', { ...fields, visitDate: '2026-06-06', animalName: 'ハリスホーク', notes: '' }),
    { id: 'species-1', kind: 'species', animalName: 'ハリスホーク', taxonomy: { order: 'タカ目', family: 'タカ科' } },
    operation('photo', { animalName: 'ハリスホーク', photo: 'data:image/jpeg;base64,xxx' }),
    ...legacyRows({ local: { zoo_wild_records: [{ id: 'w1', animalName: 'ハリスホーク', location: '河川敷' }] } }),
    operation('observation', { ...fields, animalName: 'イルカ', notes: '' }),
  ];
  // ハリスホークは別名としてモモアカノスリにまとめられ、どちらの名前でも検索できる。
  assert.equal(canonicalName('ハリスホーク'), 'モモアカノスリ');
  assert(matchesSearch('モモアカノスリ', normalizeSearchName('ハリスホーク')));
  const { changed, removeIds } = renameEntries(entries, 'モモアカノスリ', 'モモアカノスリ改');
  const kept = entries.filter(entry => !removeIds.includes(entry.id) && !changed.some(row => row.id === entry.id));
  const view = project([...kept, ...changed]);
  const animal = view.animals.get('モモアカノスリ改');
  assert(animal);
  assert.equal(animal.observations.size, 1);
  assert.deepEqual(ordered(animal.observations)[0].notes, ['観察の備考']);
  assert.equal(animal.taxonomy.family, 'タカ科');
  assert.equal(animal.photo, 'data:image/jpeg;base64,xxx');
  assert(view.visits.get(key('動物園A', '2026-06-06')).missed.has('モモアカノスリ改'));
  assert(view.animals.has('イルカ'));
  assert.equal(view.visits.get(key('動物園A', '2026-06-05')).notes[0], '訪問の備考');
  // 書き換えた記録はそのままバックアップとして読み戻せる。
  const backup = { format: 'zooaqua-field-guide', version: 2, entries: [...kept, ...changed] };
  assert.equal(parseBackup(backup).length, backup.entries.length);
});

test('rejects empty, alias and duplicate names when renaming', () => {
  const entries = [operation('observation', {
    facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05', animalName: 'イルカ', notes: '',
  })];
  assert.throws(() => renameEntries(entries, 'イルカ', '  '), /名前を入力/);
  assert.throws(() => renameEntries(entries, 'イルカ', 'ホンドフクロウ'), /フクロウ.*まとめられている/);
  assert.throws(() => renameEntries([
    ...entries,
    operation('observation', {
      facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05', animalName: 'アザラシ', notes: '',
    }),
  ], 'イルカ', 'アザラシ'), /既に別の生き物/);
  assert.deepEqual(renameEntries(entries, 'イルカ', 'イルカ'), { changed: [], removeIds: [] });
  // 写真を削除した記録（photo: null）を含むバックアップも読み込める。
  const deleted = operation('photo', { animalName: 'イルカ', photo: null });
  assert.equal(parseBackup({ format: 'zooaqua-field-guide', version: 2, entries: [deleted] }).length, 1);
});

test('edits a visit date, facility and seen/missed lists across new and legacy records', () => {
  const fields = { facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05' };
  const entries = [
    operation('visit', { ...fields, notes: '訪問の備考' }),
    operation('observation', { ...fields, animalName: 'イルカ', notes: '観察の備考' }),
    operation('missed', { ...fields, animalName: 'アザラシ', notes: '' }),
    operation('photo', { animalName: 'イルカ', photo: 'data:image/jpeg;base64,xxx' }),
    ...legacyRows({ local: {
      zoo_animal_records: [{ id: 'r1', animalName: 'ペンギン', order: 'ペンギン目', visits: [
        { facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05', notes: '' },
        { facilityName: '水族館B', facilityType: '水族館', visitDate: '2026-07-01', notes: '' },
      ] }],
      zoo_facility_visits: [{ id: 'f1', facilityName: '動物園A', facilityType: '動物園', visitDates: ['2026-06-05', '2026-08-01'] }],
      zoo_missed_records: [{ id: 'm1', animalName: 'カバ', facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05' }],
    } }),
  ];
  // 日付と施設名を変え、イルカを見られなかったへ、アザラシを見たへ切り替え、カバを消してキリンを足す。
  const result = editVisitEntries(entries, fields, {
    facilityName: '動物園A・新館', facilityType: '動物園', visitDate: '2026-06-06',
    seen: ['ペンギン', 'アザラシ', 'キリン'], missed: ['イルカ'],
  });
  const kept = entries.filter(entry => !result.removeIds.includes(entry.id));
  const finalEntries = [...kept, ...result.changed];
  const view = project(finalEntries);
  assert.equal(view.visits.has(key('動物園A', '2026-06-05')), false);
  const visit = view.visits.get(key('動物園A・新館', '2026-06-06'));
  assert.deepEqual([...visit.animals.values()].map(animal => animal.name).sort(), ['アザラシ', 'キリン', 'ペンギン']);
  assert.deepEqual([...visit.missed.values()].map(row => row.name), ['イルカ']);
  assert.deepEqual(visit.notes, ['訪問の備考']);
  // 他の訪問・写真・分類は壊れない。
  assert(view.visits.get(key('水族館B', '2026-07-01')).animals.has('ペンギン'));
  assert(view.visits.get(key('動物園A', '2026-08-01')));
  assert.equal(view.animals.get('イルカ').photo, 'data:image/jpeg;base64,xxx');
  assert.equal(view.animals.get('ペンギン').taxonomy.order, 'ペンギン目');
  // 編集後もバックアップとして読み戻せる。
  const backup = { format: 'zooaqua-field-guide', version: 2, entries: finalEntries };
  assert.equal(parseBackup(backup).length, finalEntries.length);
  // 同じ内容で再度編集しても増殖しない。
  const again = editVisitEntries(finalEntries,
    { facilityName: '動物園A・新館', visitDate: '2026-06-06' },
    { facilityName: '動物園A・新館', facilityType: '動物園', visitDate: '2026-06-06',
      seen: ['ペンギン', 'アザラシ', 'キリン'], missed: ['イルカ'] });
  assert.deepEqual(again.changed, []);
  assert.deepEqual(again.removeIds, []);
});

test('rejects invalid visit edits', () => {
  const fields = { facilityName: '動物園A', facilityType: '動物園', visitDate: '2026-06-05' };
  const entries = [operation('observation', { ...fields, animalName: 'イルカ', notes: '' })];
  assert.throws(() => editVisitEntries(entries, fields, { ...fields, facilityName: ' ', seen: [], missed: [] }), /施設名/);
  assert.throws(() => editVisitEntries(entries, fields, { ...fields, visitDate: '', seen: [], missed: [] }), /訪問日/);
  assert.throws(() => editVisitEntries(entries, fields, { ...fields, seen: ['イルカ'], missed: ['イルカ'] }), /両方/);
  assert.throws(() => editVisitEntries(entries, { facilityName: '動物園Z', visitDate: '2026-01-01' },
    { ...fields, seen: [], missed: [] }), /見つかりません/);
});
