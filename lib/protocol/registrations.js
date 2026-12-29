// Servers replace registrations by ID. Requests look them up by method,
// often several times per keypress. Keep Map order for overlapping selectors
// and rebuild the index once after a batch, only if a request needs it.
const EMPTY = Object.freeze([]);

class Registrations extends Map {
  set(id, item) {
    this.byMethod = null;
    return super.set(id, item);
  }

  delete(id) {
    this.byMethod = null;
    return super.delete(id);
  }

  clear() {
    this.byMethod = null;
    super.clear();
  }

  forMethod(method) {
    if (!this.byMethod) {
      const byMethod = new Map();
      for (const item of this.values()) {
        const key = item.method;
        let group = byMethod.get(key);
        if (!group) byMethod.set(key, (group = []));
        group.push(item);
      }
      this.byMethod = byMethod;
    }
    return this.byMethod.get(method) ?? EMPTY;
  }
}

function registrationsFor(manager, session, method) {
  const registrations = manager.dynamicCapabilities?.get(session);
  if (!registrations?.size) return EMPTY;
  if (registrations instanceof Registrations) return registrations.forMethod(method);
  // Session hosts can supply a plain mutable Map without invalidation hooks.
  return [...registrations.values()].filter((item) => item.method === method);
}

module.exports = { Registrations, registrationsFor };
