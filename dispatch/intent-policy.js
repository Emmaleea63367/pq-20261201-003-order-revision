export const products=['diesel-demo','gasoline-demo','blend-demo'];
export const purposes=['regular','reserve','exercise'];

// Routine issue is the broad authorization: a reserve delivery may be used for
// an ordinary requirement, but not the other way round.  Exercise is isolated
// from real use in both directions.
const purposeCoverage=Object.freeze({
  regular:['regular','reserve'],
  reserve:['reserve'],
  exercise:['exercise'],
});

export function purposeCovers(approved,requiredPurpose) {
  return purposeCoverage[approved]?.includes(requiredPurpose)??false;
}

// An old delivery may only be counted toward a new intent when the exact
// product was produced, the approved purpose covers the new purpose, and the
// delivered quantity is at least what the new intent requires.  Anything else
// is a different requirement and cannot silently complete it.
export function deliverySatisfies(intent,delivery) {
  return delivery.product===intent.product&&
    purposeCovers(delivery.purpose,intent.purpose)&&
    delivery.quantity>=intent.quantity;
}
