// backend/src/utils/branchContact.js
//
// Datos de contacto que imprime un formato (encabezado de PDF, tirilla,
// páginas públicas). En una empresa con MÁS DE UNA sede activa, la dirección,
// el teléfono y el correo son los de la sede del documento; el NIT, el nombre
// y el logo siguen siendo los de la empresa. Con una sola sede (o si el
// documento no tiene sede) se usan los de la empresa, como siempre.
//
// Devuelve un objeto plano con los mismos campos del tenant (los servicios de
// PDF solo leen tenant.address / tenant.phone / tenant.email…), más
// branch_name cuando aplica.

const CACHE_TTL_MS = 5 * 60 * 1000;
const multiCache = new Map(); // tenantId -> { multi, at }

async function hasSeveralBranches(tenantId) {
  const hit = multiCache.get(tenantId);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.multi;
  const { Branch } = require('../models');
  const count = await Branch.count({ where: { tenant_id: tenantId, is_active: true } });
  const multi = count > 1;
  multiCache.set(tenantId, { multi, at: Date.now() });
  return multi;
}

async function resolveBranch(branchOrId) {
  if (!branchOrId) return null;
  if (typeof branchOrId === 'object') return branchOrId;
  const { Branch } = require('../models');
  return Branch.findByPk(branchOrId, { attributes: ['id', 'name', 'address', 'city', 'phone', 'email'] });
}

/** Contacto de la sede aplicado sobre el tenant (puro, para pruebas). */
function applyBranchContact(tenant, branch) {
  const base = typeof tenant?.toJSON === 'function' ? tenant.toJSON() : { ...(tenant || {}) };
  if (!branch) return base;
  const street = branch.address ? [branch.address, branch.city].filter(Boolean).join(', ') : base.address;
  // "Sede Sur · Calle 30 # 65-12, Medellín": el formato dice de qué sede es.
  const sede = branch.name ? `Sede ${String(branch.name).replace(/^sede\s+/i, '')}` : '';
  const address = [sede, street].filter(Boolean).join(' · ');
  return {
    ...base,
    address,
    phone: branch.phone || base.phone,
    email: branch.email || base.email,
    branch_name: branch.name || null,
  };
}

/**
 * Tenant para imprimir un documento de la sede `branchOrId` (objeto Branch o
 * id). Si la empresa tiene una sola sede o no hay sede, devuelve el tenant tal
 * cual (mismo objeto). Nunca falla: ante un error usa los datos de la empresa.
 */
async function tenantForBranch(tenant, branchOrId) {
  if (!tenant || !branchOrId) return tenant;
  try {
    if (!(await hasSeveralBranches(tenant.id))) return tenant;
    const branch = await resolveBranch(branchOrId);
    return branch ? applyBranchContact(tenant, branch) : tenant;
  } catch {
    return tenant;
  }
}

function invalidateBranchContactCache(tenantId) {
  if (tenantId) multiCache.delete(tenantId); else multiCache.clear();
}

module.exports = { tenantForBranch, applyBranchContact, invalidateBranchContactCache };
