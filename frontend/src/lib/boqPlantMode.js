// The picker uses assigned plant IDs. Never infer plant ownership from a name,
// user role, or availability of a backend feature flag.
export function boqPlantMode(access, selected) {
  if (!access) return 'loading';
  const plants = Array.isArray(access.plants) ? access.plants : [];
  // Invalid remembered selection must not fall back to another plant.
  if (access.selectedIgnored) return 'select';
  const current = selected ? plants.find(p => String(p._id) === String(selected))
    : !access.allPlants && plants.length === 1 ? plants[0] : null;
  if (current) return String(current.code).toUpperCase() === 'NILS002' ? 'civil' : 'panel';
  if (selected || access.allPlants || !plants.length || plants.some(p => String(p.code).toUpperCase() === 'NILS002')) return 'select';
  // Existing non-National, restricted multi-plant workflows remain unchanged.
  return 'panel';
}
