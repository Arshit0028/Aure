import mongoose from 'mongoose';

const { Schema } = mongoose;

/**
 * Which plants a user may see and act in.
 *
 * Kept beside User rather than on it. User is compiled before this release and
 * adding paths to a compiled schema silently discards writes; a separate,
 * audited record also keeps "who may see Baddi" out of the generic user CRUD,
 * where it could be changed without the separation-of-duties check the access
 * endpoint enforces.
 *
 *   allPlants: true   → every plant, including plants created later
 *                       (defaultPlant, if set, is their home plant for new records)
 *   plants: [...]     → exactly these
 *   no record         → see PLANT_SCOPE_STRICT in tenancy/plantScope.js
 *
 * This collection deliberately has no `plant` path, so the plant-scope plugin
 * never applies to it — resolving a user's scope must not itself be scoped.
 */
const register = (name, schema) => mongoose.models[name] || mongoose.model(name, schema);

const userPlantAccessSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    allPlants: { type: Boolean, default: false },
    plants: [{ type: Schema.Types.ObjectId, ref: 'Plant' }],
    defaultPlant: { type: Schema.Types.ObjectId, ref: 'Plant' },
    version: { type: Number, default: 1 },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reason: { type: String, trim: true, maxlength: 300 },
  },
  { timestamps: true, collection: 'user_plant_access' },
);

userPlantAccessSchema.pre('validate', function defaultMustBeAssigned(next) {
  /* An all-plants user may still have a HOME plant: records they create with
     nothing to inherit a plant from are stamped with it. */
  if (this.allPlants) {
    this.plants = [];
  } else if (this.defaultPlant && !this.plants.some((p) => String(p) === String(this.defaultPlant))) {
    this.invalidate('defaultPlant', 'The default plant must be one of the assigned plants.');
  }
  if (!this.allPlants && this.plants.length === 0) {
    this.invalidate('plants', 'Assign at least one plant, or choose all plants.');
  }
  next();
});

export const UserPlantAccess = register('UserPlantAccess', userPlantAccessSchema);
export default UserPlantAccess;
