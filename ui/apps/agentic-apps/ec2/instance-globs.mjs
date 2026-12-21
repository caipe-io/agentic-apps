// These functions also run in the serialized workspace view.
export function parseInstanceGlobs(input) {
  const patterns = [...new Set(input.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))];
  if (patterns.length > 20 || patterns.some((pattern) => pattern.length > 256)) {
    throw new Error("Use up to 20 patterns of at most 256 characters each.");
  }
  return patterns;
}

// Match whole names. Only * and ? are special, so input never becomes executable regex.
export function matchesInstanceName(name, patterns = []) {
  if (!name || !patterns.length) return false;
  const text = name.toLowerCase();
  return patterns.some((pattern) => {
    let i = 0, j = 0, star = -1, retry = 0;
    while (i < text.length) {
      if (pattern[j] === "*") {
        star = j++;
        retry = i;
      } else if (pattern[j] === "?" || pattern[j] === text[i]) {
        i++;
        j++;
      } else if (star >= 0) {
        j = star + 1;
        i = ++retry;
      } else return false;
    }
    while (pattern[j] === "*") j++;
    return j === pattern.length;
  });
}
