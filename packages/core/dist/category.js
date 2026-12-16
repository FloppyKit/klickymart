export const V1_CATEGORIES = ["shopping"];
/** v1 directory is shopping/consumer goods; filter validates the vertical slug. */
export function categoryMatchesRow(category, _row) {
    if (category === "shopping")
        return true;
    return false;
}
