// The chart reader's banner token is also based on normalized name, DOB and patient ID.
// Require a complete banner and a separate visit binding for the mapping path.
export function patientBinding(identity) {
  const {name, dob, patient_id, visit_id} = identity ?? {};
  for (const value of [name, dob, patient_id, visit_id]) {
    if (typeof value !== 'string' || !value.trim() || value.length > 256) return null;
  }
  const normalize = value => value.replace(/\s+/g, ' ').trim().toLowerCase();
  return JSON.stringify([normalize(name), normalize(dob), patient_id, visit_id]);
}
