// Amortiguadores y Freno de Oriente — 29/12/2026
// 1) Unifica productos duplicados "MP-<código>" + "<código>" (mismo código, mismo tipo de repuesto):
//    se conserva el de código limpio; recibe existencias, costo promedio ponderado, precios/datos que le
//    falten y TODAS las referencias (ventas, OT, compras, movimientos, proveedores...). El MP- queda
//    inactivo, sin existencias y con nota "Unificado en ...". Kardex (previous/new_stock) recalculado.
// 2) Crea "SOPORTE MOTOR EAGLE 4271" y pone categoría SOPORTES DE MOTOR + marca a los soportes pedidos.
// 3) Aplica la toma física TF-2026-00001 con fecha 15/12/2026 usando el flujo de Pitbox
//    (createAdjustmentCore + confirmAdjustmentCore + generateAdjustmentEntry) contra el producto unificado.
//
//   node scripts_ayf_unificar_y_conteo.cjs           -> simulación (ROLLBACK)
//   node scripts_ayf_unificar_y_conteo.cjs --apply   -> escribe (COMMIT)
// Respaldo previo: 00 - Documentación/Clientes/Amortiguadores y Frenos/Respaldo BD/tenant_ayf_antes_unificacion_2026-12-29.dump
const fs = require('fs');
const path = require('path');
const envTxt = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
const PROD = (envTxt.match(/postgresql:\/\/neondb_owner[^\s'"]+/) || [])[0];
if (!PROD) throw new Error('Sin URL de producción');
process.env.DATABASE_URL = PROD; process.env.POSTGRES_URL = PROD;
require('dotenv').config({ path: path.join(__dirname, '.env') });
process.env.DATABASE_URL = PROD; process.env.POSTGRES_URL = PROD;
const ExcelJS = require('exceljs');

const S = 'tenant_amortiguadores_y_freno_de_oriente';
const TENANT_ID = 'df8b8010-65ab-4227-a096-81999131792b';
const USER_ID = '7e3d3774-f104-493b-ba41-c767b54e840f';
const COUNT_ID = '6a84fe40-f94f-4406-a881-6d3c55f21d55';
const COUNT_DATE = '2026-12-15T12:00:00';
const SOPORTES_CAT = '73c6704c-300f-48c6-8356-e86664fcc053';
const XLSX = path.resolve(__dirname, '../00 - Documentación/Clientes/Amortiguadores y Frenos/Para cargar/TF-2026-00001_con_conteo_diciembre.xlsx');
const REPORT = path.resolve(__dirname, '../00 - Documentación/Clientes/Amortiguadores y Frenos/Para cargar/unificacion_y_conteo_resultado.json');
const APPLY = process.argv.includes('--apply');
const SUPPORT_UPDATES = [ // pedido del usuario: categoría + marca
  { sku: '11360-5RA0B', brand: 'StarParts' }, { sku: '113609519R', brand: 'Yamasaki' }, { sku: '11210-8798R', brand: 'Yamasaki' },
];
const r2 = (n) => Math.round(Number(n) * 100) / 100;
const r4 = (n) => Math.round(Number(n) * 10000) / 10000;

// ---------- reglas de duplicados (mismas de la revisión)
const A = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const nk = (s) => A(s).replace(/[^A-Z0-9]/g, '');
const dupKey = (sku) => A(sku).trim().replace(/^MP-/, '').replace(/\s+/g, '');
const FAM = [['AMORT', 'AMORT'], ['PAST', 'PASTA'], ['DISCO', 'DISCO'], ['CAMPANA', 'CAMPANA'], ['BANDA', 'BANDA'], ['BUJE', 'BUJE'], ['TIJERA', 'TIJERA'], ['BRAZO', 'BRAZO'], ['ROTULA', 'ROTULA'], ['ESFERA', 'ROTULA'], ['TERMINAL', 'TERMINAL'], ['AXIAL', 'AXIAL'], ['SOPORTE', 'SOPORTE'], ['SOP.', 'SOPORTE'], ['CAJA', 'CAJA'], ['ESPIRAL', 'ESPIRAL'], ['ESPIURAL', 'ESPIRAL'], ['BIELETA', 'BIELETA'], ['MUNECO', 'BIELETA'], ['ROD', 'RODAMIENTO'], ['KIT', 'KIT'], ['BOMBA', 'BOMBA'], ['FILTRO', 'FILTRO'], ['CAUCHO', 'CAUCHO'], ['CILINDRO', 'CILINDRO'], ['MANGUERA', 'MANGUERA'], ['PUNTA', 'PUNTA'], ['SENSOR', 'SENSOR'], ['LIQUIDO', 'LIQUIDO'], ['ACEITE', 'ACEITE'], ['BOCIN', 'BOCIN'], ['BARRA', 'BARRA'], ['MUELLE', 'MUELLE'], ['GUARDAPOLVO', 'GUARDAPOLVO'], ['ESTABILIZADOR', 'BIELETA'], ['CREMALLERA', 'CAJA'], ['MANZANA', 'MANZANA'], ['TOYOTA', '?'], ['PLUMILLA', 'PLUMILLA']];
const fam = (n) => { const w = A(n).trim(); for (const [p, f] of FAM) if (w.startsWith(p)) return f; return w.split(' ')[0] || ''; };
function similarity(a, b) { // Ratcliff/Obershelp como difflib
  a = nk(a); b = nk(b);
  const m = (x, y) => {
    if (!x.length || !y.length) return 0;
    let best = 0, bi = 0, bj = 0;
    for (let i = 0; i < x.length; i++) for (let j = 0; j < y.length; j++) {
      let k = 0; while (i + k < x.length && j + k < y.length && x[i + k] === y[j + k]) k++;
      if (k > best) { best = k; bi = i; bj = j; }
    }
    if (!best) return 0;
    return best + m(x.slice(0, bi), y.slice(0, bj)) + m(x.slice(bi + best), y.slice(bj + best));
  };
  return (a.length + b.length) ? (2 * m(a, b)) / (a.length + b.length) : 1;
}

(async () => {
  const models = require('./src/models');
  const { sequelize } = models;
  const { runWithTenantSchema } = require('./src/config/tenantContext');
  const { createAdjustmentCore, confirmAdjustmentCore } = require('./src/controllers/inventory/adjustments.controller');
  const { createDraftEntry, getMappedAccountId } = require('./src/services/accounting/journalEntry.service');
  const q = async (sql, repl, t) => (await sequelize.query(sql, { replacements: repl, transaction: t }))[0];

  // conteo del Excel
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(XLSX);
  const ws = wb.getWorksheet('Conteo');
  const countedRaw = new Map();
  ws.eachRow((row, n) => {
    if (n === 1) return;
    const v = row.getCell(7).value; const pid = row.getCell(9).value;
    if (v === null || v === undefined || v === '' || !pid) return;
    countedRaw.set(String(pid), Number(typeof v === 'object' && v.result !== undefined ? v.result : v));
  });

  await runWithTenantSchema(S, async () => {
    const t = await sequelize.transaction();
    const report = { simulacion: !APPLY };
    try {
      // ================= 1. UNIFICACIÓN
      const prods = await q(`select id, sku, name, product_type, current_stock::float stock, average_cost::float cost from ${S}.products where tenant_id=:tid`, { tid: TENANT_ID }, t);
      const before = (await q(`select count(*)::int n, count(*) filter (where is_active)::int act, sum(current_stock)::float stock from ${S}.products`, {}, t))[0];
      const groups = new Map();
      for (const p of prods) {
        if (p.product_type === 'service') continue;
        const k = dupKey(p.sku); if (k.length < 3) continue;
        if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p);
      }
      const otRefs = new Map((await q(`select product_id, count(*)::int n from ${S}.work_order_items where product_id is not null group by 1`, {}, t)).map((r) => [r.product_id, r.n]));
      const pairs = []; const review = [];
      for (const v of groups.values()) {
        if (v.length < 2) continue;
        const fams = new Set(v.map((p) => fam(p.name)));
        const s = Math.min(...v.slice(1).map((p) => similarity(v[0].name, p.name)));
        if (!((fams.size === 1 && !fams.has('?')) || s >= 0.75)) { review.push(v.map((p) => `${p.sku} | ${p.name}`)); continue; }
        const sorted = [...v].sort((a, b) => (/^MP-/i.test(a.sku) - /^MP-/i.test(b.sku)) || ((otRefs.get(b.id) || 0) - (otRefs.get(a.id) || 0)) || (Math.abs(b.stock) - Math.abs(a.stock)));
        const keep = sorted[0];
        for (const r of sorted.slice(1)) pairs.push({ retired: r.id, survivor: keep.id });
      }
      report.grupos_unificados = new Set(pairs.map((p) => p.survivor)).size;
      report.productos_retirados = pairs.length;
      report.grupos_para_revisar_a_mano = review;

      await q(`create temp table dmap (retired uuid primary key, survivor uuid not null) on commit drop`, {}, t);
      for (let i = 0; i < pairs.length; i += 1000) {
        const chunk = pairs.slice(i, i + 1000);
        await q(`insert into dmap values ${chunk.map((_, j) => `(:r${j}, :s${j})`).join(',')}`,
          Object.fromEntries(chunk.flatMap((p, j) => [[`r${j}`, p.retired], [`s${j}`, p.survivor]])), t);
      }

      // datos del producto que se conserva
      await q(`
        with agg as (
          select d.survivor,
            sum(r.current_stock) stock_r,
            sum(case when r.current_stock > 0 then r.current_stock * r.average_cost else 0 end) val_r,
            sum(case when r.current_stock > 0 then r.current_stock else 0 end) pos_r,
            max(r.average_cost) cost_r
          from dmap d join ${S}.products r on r.id = d.retired group by d.survivor)
        update ${S}.products s set
          average_cost = case
            when (greatest(s.current_stock,0) + a.pos_r) > 0 and (case when s.current_stock>0 then s.current_stock*s.average_cost else 0 end + a.val_r) > 0
              then round((case when s.current_stock>0 then s.current_stock*s.average_cost else 0 end + a.val_r) / (greatest(s.current_stock,0) + a.pos_r), 2)
            when coalesce(s.average_cost,0) > 0 then s.average_cost else coalesce(a.cost_r,0) end,
          current_stock = s.current_stock + a.stock_r,
          available_stock = s.current_stock + a.stock_r - coalesce(s.reserved_stock,0),
          updated_at = now()
        from agg a where a.survivor = s.id`, {}, t);

      // campos vacíos del que se conserva ← del retirado (el primero que tenga dato)
      const fill = ['category_id', 'brand', 'model', 'location', 'location_id', 'main_supplier_id', 'unspsc_code', 'image_url', 'manufacturer_code', 'supplier_sku'];
      for (const f of fill) {
        await q(`update ${S}.products s set ${f} = x.v from (select distinct on (d.survivor) d.survivor, r.${f} v from dmap d join ${S}.products r on r.id=d.retired where r.${f} is not null and r.${f}::text <> '' order by d.survivor) x
                 where x.survivor = s.id and (s.${f} is null or s.${f}::text = '')`, {}, t);
      }
      for (const f of ['base_price', 'sale_price', 'min_sale_price', 'wholesale_price', 'last_purchase_cost', 'min_stock', 'max_stock']) {
        await q(`update ${S}.products s set ${f} = x.v from (select d.survivor, max(r.${f}) v from dmap d join ${S}.products r on r.id=d.retired group by 1) x
                 where x.survivor = s.id and coalesce(s.${f},0) = 0 and coalesce(x.v,0) > 0`, {}, t);
      }
      await q(`update ${S}.products s set last_purchase_date = x.v from (select d.survivor, max(r.last_purchase_date) v from dmap d join ${S}.products r on r.id=d.retired group by 1) x
               where x.survivor = s.id and x.v is not null and (s.last_purchase_date is null or s.last_purchase_date < x.v)`, {}, t);
      // código de barras: se libera del retirado y pasa si el que se conserva no tiene
      await q(`create temp table dbar on commit drop as select distinct on (d.survivor) d.survivor, r.barcode from dmap d join ${S}.products r on r.id=d.retired where r.barcode is not null and r.barcode<>'' order by d.survivor`, {}, t);
      await q(`update ${S}.products r set barcode = null from dmap d where d.retired = r.id`, {}, t);
      await q(`update ${S}.products s set barcode = b.barcode from dbar b where b.survivor = s.id and (s.barcode is null or s.barcode='')
               and not exists (select 1 from ${S}.products o where o.barcode = b.barcode)`, {}, t);
      // código anterior (MP-...) queda buscable en código interno
      await q(`update ${S}.products s set internal_code = x.codes from (select d.survivor, string_agg(r.sku, ' / ') codes from dmap d join ${S}.products r on r.id=d.retired group by 1) x
               where x.survivor = s.id and (s.internal_code is null or s.internal_code='')`, {}, t);

      // referencias
      const refs = await q(`select conrelid::regclass::text tbl, a.attname col from pg_constraint c join pg_attribute a on a.attrelid=c.conrelid and a.attnum=any(c.conkey)
                            where c.contype='f' and c.confrelid='${S}.products'::regclass`, {}, t);
      // tablas con única por producto: quitar filas del retirado que chocarían
      await q(`delete from ${S}.product_suppliers r using dmap d where r.product_id=d.retired and exists (select 1 from ${S}.product_suppliers s where s.product_id=d.survivor and s.supplier_id=r.supplier_id)`, {}, t);
      await q(`delete from ${S}.product_suppliers r using dmap d where r.product_id=d.retired and r.supplier_code is not null and exists (select 1 from ${S}.product_suppliers s where s.product_id=d.survivor and s.supplier_id=r.supplier_id and s.supplier_code=r.supplier_code)`, {}, t);
      await q(`delete from ${S}.product_equivalence_group_members r using dmap d where r.product_id=d.retired and exists (select 1 from ${S}.product_equivalence_group_members s where s.group_id=r.group_id and s.product_id=d.survivor)`, {}, t);
      // dos retirados del mismo grupo que van al mismo producto: queda uno
      await q(`delete from ${S}.product_equivalence_group_members r using dmap d where r.product_id=d.retired and exists (
                 select 1 from ${S}.product_equivalence_group_members o join dmap d2 on d2.retired=o.product_id
                 where o.group_id=r.group_id and d2.survivor=d.survivor and o.id < r.id)`, {}, t);
      await q(`delete from ${S}.product_suppliers r using dmap d where r.product_id=d.retired and exists (
                 select 1 from ${S}.product_suppliers o join dmap d2 on d2.retired=o.product_id
                 where o.supplier_id=r.supplier_id and d2.survivor=d.survivor and o.id < r.id)`, {}, t);
      await q(`delete from ${S}.product_prices r using dmap d where r.product_id=d.retired and exists (select 1 from ${S}.product_prices s where s.product_id=d.survivor and s.price_list_id=r.price_list_id)`, {}, t);
      await q(`delete from ${S}.product_warehouse_stock r using dmap d where r.product_id=d.retired`, {}, t); // vacía en este tenant
      await q(`delete from ${S}.oo_product_profiles r using dmap d where r.product_id=d.retired and exists (select 1 from ${S}.oo_product_profiles s where s.product_id=d.survivor)`, {}, t);
      await q(`delete from ${S}.physical_count_items r using dmap d where r.product_id=d.retired`, {}, t);
      await q(`delete from ${S}.stock_alerts r using dmap d where r.product_id=d.retired`, {}, t);
      const moved = {};
      for (const { tbl, col } of refs) {
        const [, n] = await sequelize.query(`update ${tbl} x set ${col} = d.survivor from dmap d where x.${col} = d.retired`, { transaction: t });
        const cnt = typeof n === 'number' ? n : (n?.rowCount ?? 0);
        if (cnt) moved[`${tbl.replace(S + '.', '')}.${col}`] = cnt;
      }
      report.referencias_movidas = moved;
      // grupos de equivalencia que quedaron con un solo producto
      const [, dg] = await sequelize.query(`delete from ${S}.product_equivalence_groups g where (select count(*) from ${S}.product_equivalence_group_members m where m.group_id=g.id) < 2`, { transaction: t });
      report.grupos_equivalencia_borrados = dg?.rowCount ?? dg;

      // retirados: inactivos, sin existencias
      await q(`update ${S}.products r set is_active=false, current_stock=0, available_stock=0, reserved_stock=0, is_for_sale=false, is_for_purchase=false,
                 notes = trim(coalesce(r.notes,'') || ' Unificado en ' || s.sku || ' el 29/12/2026 (duplicado de la importación).'), updated_at=now()
               from dmap d join ${S}.products s on s.id=d.survivor where d.retired=r.id`, {}, t);

      // kardex: previous/new_stock de los productos unificados, hacia atrás desde la existencia actual
      await q(`with mv as (
                 select m.id, m.product_id, case when m.direction='in' then m.quantity else -m.quantity end sq,
                   sum(case when m.direction='in' then m.quantity else -m.quantity end) over (partition by m.product_id order by m.movement_date desc, m.created_at desc, m.id desc
                     rows between unbounded preceding and 1 preceding) later
                 from ${S}.inventory_movements m where m.product_id in (select distinct survivor from dmap))
               update ${S}.inventory_movements x set new_stock = round(p.current_stock - coalesce(mv.later,0), 2),
                 previous_stock = round(p.current_stock - coalesce(mv.later,0) - mv.sq, 2),
                 stock_after = case when x.stock_after is null then null else round(p.current_stock - coalesce(mv.later,0), 4) end,
                 stock_before = case when x.stock_before is null then null else round(p.current_stock - coalesce(mv.later,0) - mv.sq, 4) end
               from mv join ${S}.products p on p.id = mv.product_id where x.id = mv.id`, {}, t);

      const after = (await q(`select count(*)::int n, count(*) filter (where is_active)::int act, sum(current_stock)::float stock from ${S}.products`, {}, t))[0];
      report.productos = { antes: before, despues_unificar: after };
      if (Math.abs(before.stock - after.stock) > 0.01) throw new Error(`La suma de existencias cambió al unificar: ${before.stock} → ${after.stock}`);

      // ================= 2. SOPORTES pedidos
      for (const u of SUPPORT_UPDATES) {
        const [, n] = await sequelize.query(`update ${S}.products set category_id=:cat, brand=:brand, updated_at=now() where sku=:sku and is_active`, { replacements: { cat: SOPORTES_CAT, brand: u.brand, sku: u.sku }, transaction: t });
        if (!(n?.rowCount ?? n)) throw new Error(`No se encontró el soporte ${u.sku}`);
      }
      const exists = await q(`select id from ${S}.products where sku='4271'`, {}, t);
      let eagleId = exists[0]?.id;
      if (!eagleId) {
        eagleId = (await q(`insert into ${S}.products (id, tenant_id, sku, name, brand, category_id, product_type, unit_of_measure, units_per_package,
            average_cost, last_purchase_cost, sale_price, base_price, current_stock, reserved_stock, available_stock, min_stock, track_inventory, allow_negative_stock,
            has_tax, tax_percentage, price_includes_tax, tax_config, is_active, is_for_sale, is_for_purchase, notes, created_at, updated_at)
          values (gen_random_uuid(), :tid, '4271', 'SOPORTE MOTOR EAGLE 4271', 'Eagle', :cat, 'simple', 'unit', 1, 0, 0, 0, 0, 0, 0, 0, 0, true, true,
            true, 19, true, '{"iva":{"rate":19,"enabled":true},"inc":{"rate":0,"enabled":false},"ica":{"rate":0,"enabled":false},"iva_status":"gravado"}'::jsonb,
            true, true, true, 'Creado en la toma física de dic-2026 (completar nombre, costo y precio).', now(), now()) returning id`, { tid: TENANT_ID, cat: SOPORTES_CAT }, t))[0].id;
      }
      report.soporte_eagle_creado = !exists[0];

      // ================= 3. TOMA FÍSICA con fecha 15/12/2026
      const survivorOf = new Map((await q(`select retired, survivor from dmap`, {}, t)).map((r) => [r.retired, r.survivor]));
      const counted = new Map();
      const doubleCounted = [];
      for (const [pid, qty] of countedRaw) {
        const target = survivorOf.get(pid) || pid;
        if (counted.has(target)) doubleCounted.push(target);
        counted.set(target, r4((counted.get(target) || 0) + qty));
      }
      counted.set(eagleId, r4((counted.get(eagleId) || 0) + 2));
      report.conteo = { productos_contados: counted.size, contados_en_dos_duplicados_sumados: doubleCounted.length };

      const cur = new Map((await q(`select id, current_stock::float s, product_type, track_inventory, is_active from ${S}.products where id in (:ids)`, { ids: [...counted.keys()] }, t)).map((r) => [r.id, r]));
      const entryItems = [], exitItems = [], skipped = [];
      for (const [pid, qty] of counted) {
        const p = cur.get(pid);
        if (!p || p.product_type === 'service' || p.track_inventory === false) { skipped.push(pid); continue; }
        const diff = r4(qty - p.s);
        if (diff > 0) entryItems.push({ product_id: pid, quantity: diff });
        else if (diff < 0) exitItems.push({ product_id: pid, quantity: -diff });
      }
      const wh = (await q(`select id from ${S}.warehouses order by created_at limit 1`, {}, t))[0].id;
      const adjs = [];
      for (const [type, items] of [['entrada', entryItems], ['salida', exitItems]]) {
        if (!items.length) continue;
        const created = await createAdjustmentCore({
          tenant_id: TENANT_ID, user_id: USER_ID, adjustment_type: type, reason: 'toma_fisica', warehouse_id: wh,
          adjustment_date: new Date(COUNT_DATE), notes: 'Toma física TF-2026-00001 (conteo del 15/12/2026)', items, physical_count_id: COUNT_ID,
        }, t);
        const confirmed = await confirmAdjustmentCore({ tenant_id: TENANT_ID, user_id: USER_ID, adjustment_id: created.adjustment_id }, t);
        adjs.push({ type, id: created.adjustment_id, number: created.adjustment_number, adjustment: confirmed.adjustment, items: items.length, units: r2(items.reduce((s, i) => s + i.quantity, 0)) });
      }

      // ítems del conteo + cierre de la sesión
      const val = await q(`select sum(case when ai.quantity>0 and a.adjustment_type='entrada' then ai.quantity*ai.unit_cost else 0 end)::float sv,
                                  sum(case when a.adjustment_type='salida' then ai.quantity*ai.unit_cost else 0 end)::float fv
                           from ${S}.inventory_adjustment_items ai join ${S}.inventory_adjustments a on a.id=ai.adjustment_id where a.id in (:ids)`,
        { ids: adjs.length ? adjs.map((a) => a.id) : ['00000000-0000-0000-0000-000000000000'] }, t);
      for (const [pid, qty] of counted) {
        const p = cur.get(pid); if (!p) continue;
        await q(`update ${S}.physical_count_items set counted_qty=:c, diff_qty=:d, applied=true, counted_at=:dt, updated_at=now() where count_id=:cid and product_id=:pid`,
          { c: qty, d: r4(qty - p.s), dt: COUNT_DATE, cid: COUNT_ID, pid }, t);
      }
      const ent = adjs.find((a) => a.type === 'entrada'); const sal = adjs.find((a) => a.type === 'salida');
      const totalItems = (await q(`select count(*)::int n from ${S}.physical_count_items where count_id=:cid`, { cid: COUNT_ID }, t))[0].n;
      await q(`update ${S}.physical_counts set status='applied', applied_by=:u, applied_at=:dt, entry_adjustment_id=:e, exit_adjustment_id=:x,
                 total_products=:tot, counted_products=:cp, not_counted_products=:nc, conflict_products=0, error_rows=0,
                 surplus_products=:sp, surplus_qty=:sq, surplus_value=:sv, shortage_products=:fp, shortage_qty=:fq, shortage_value=:fv,
                 notes='Aplicado por SPI el 29/12/2026 con fecha del conteo 15/12/2026 (fotos de la libreta). Productos duplicados MP- unificados antes de aplicar.', updated_at=now()
               where id=:cid`, {
        u: USER_ID, dt: COUNT_DATE, e: ent?.id || null, x: sal?.id || null, tot: totalItems, cp: counted.size, nc: Math.max(0, totalItems - counted.size),
        sp: entryItems.length, sq: ent?.units || 0, sv: r2(val[0].sv || 0), fp: exitItems.length, fq: sal?.units || 0, fv: r2(val[0].fv || 0), cid: COUNT_ID,
      }, t);

      // asientos en borrador (dentro de la transacción)
      // mismas cuentas que generateAdjustmentEntry, pero en esta transacción
      const invAcc = await getMappedAccountId(TENANT_ID, 'purchase_inventory', t);
      const surAcc = await getMappedAccountId(TENANT_ID, 'inventory_adjustment_surplus', t);
      const shoAcc = await getMappedAccountId(TENANT_ID, 'inventory_adjustment_shortage', t);
      if (!invAcc || !surAcc || !shoAcc) throw new Error('Falta mapeo de cuentas de inventario/sobrante/faltante');
      for (const a of adjs) {
        const tot = r2((await q(`select sum(quantity*unit_cost)::float v from ${S}.inventory_adjustment_items where adjustment_id=:id`, { id: a.id }, t))[0].v || 0);
        a.valor = tot;
        if (tot <= 0) continue;
        const lines = a.type === 'entrada'
          ? [{ account_id: invAcc, debit: tot, credit: 0, description: 'Sobrante de inventario' }, { account_id: surAcc, debit: 0, credit: tot, description: 'Sobrante de inventario' }]
          : [{ account_id: shoAcc, debit: tot, credit: 0, description: 'Faltante/merma de inventario' }, { account_id: invAcc, debit: 0, credit: tot, description: 'Faltante/merma de inventario' }];
        const e = await createDraftEntry(TENANT_ID, {
          branchId: a.adjustment.branch_id || null, entryDate: COUNT_DATE, sourceType: 'inventory_adjustment', sourceId: a.id,
          description: `Ajuste de inventario ${a.number} (toma_fisica TF-2026-00001)`, lines, createdBy: USER_ID,
        }, t);
        a.asiento = e?.entry_number || e?.id || null;
      }
      report.ajustes = adjs.map(({ adjustment, ...a }) => a);
      report.valor = { sobrantes: r2(val[0].sv || 0), faltantes: r2(val[0].fv || 0) };
      report.omitidos_servicio = skipped.length;

      const fin = (await q(`select count(*)::int n, count(*) filter (where is_active)::int act, sum(current_stock)::float stock,
          (select count(*)::int from ${S}.inventory_movements m where m.product_id in (select retired from dmap)) mov_en_retirados,
          (select count(*)::int from ${S}.sale_items i where i.product_id in (select retired from dmap)) ventas_en_retirados,
          (select count(*)::int from ${S}.work_order_items i where i.product_id in (select retired from dmap)) ot_en_retirados
        from ${S}.products`, {}, t))[0];
      report.final = fin;
      // verificación: existencia final = conteo para los contados
      const bad = await q(`select count(*)::int n from ${S}.products p where p.id in (:ids) and abs(p.current_stock - (:cnt::jsonb ->> p.id::text)::numeric) > 0.001`,
        { ids: [...counted.keys()], cnt: JSON.stringify(Object.fromEntries(counted)) }, t);
      report.contados_que_no_quedaron_en_el_conteo = bad[0].n;

      console.log(JSON.stringify({ ...report, grupos_para_revisar_a_mano: report.grupos_para_revisar_a_mano.length }, null, 2));
      fs.writeFileSync(REPORT, JSON.stringify(report, null, 2));
      if (bad[0].n) throw new Error('Hay productos contados cuya existencia no quedó igual al conteo');
      if (APPLY) { await t.commit(); console.log('>>> COMMIT: escrito en producción.'); }
      else { await t.rollback(); console.log('>>> SIMULACIÓN: ROLLBACK, nada quedó escrito.'); }
    } catch (e) {
      if (!t.finished) await t.rollback();
      console.error('ERROR, ROLLBACK:', e.payload?.message || e.message, e.stack?.split('\n').slice(0, 4).join(' | ')); process.exitCode = 1;
    }
  });
  await sequelize.close();
})().catch((e) => { console.error('ERROR:', e.message); process.exitCode = 1; });
