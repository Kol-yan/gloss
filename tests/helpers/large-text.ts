const PLACES = ["garden", "kitchen", "station", "library", "harbour", "village", "theatre", "market"];

/** Different sentences, together a little longer than `length` characters. */
export function prose(length: number, seed = "first"): string {
  let text = "";
  for (let at = 1; text.length < length; at += 1) {
    text += `${text ? " " : ""}The ${seed} guide number ${at} describe the old ${PLACES[at % PLACES.length]} near our house.`;
  }
  return text;
}
