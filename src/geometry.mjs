// 一维垄向区间运算。所有区间采用半开 [from, to)，单位米。

export function length([from, to]) {
  return Math.max(0, to - from);
}

export function intersect(a, b) {
  if (!a || !b) return null;
  const from = Math.max(a[0], b[0]);
  const to = Math.min(a[1], b[1]);
  return to > from ? [from, to] : null;
}

export function overlapLength(a, b) {
  const part = intersect(a, b);
  return part ? length(part) : 0;
}

/** 合并相交或相接的区间，返回互不重叠的并集。 */
export function union(intervals) {
  const sorted = intervals
    .filter((item) => Array.isArray(item) && item[1] > item[0])
    .map((item) => [item[0], item[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item[0] <= last[1]) {
      last[1] = Math.max(last[1], item[1]);
    } else {
      merged.push([...item]);
    }
  }
  return merged;
}

/** 多区间公共交集。 */
export function intersectAll(intervals) {
  const list = intervals.filter(Boolean);
  if (!list.length) return null;
  let current = [...list[0]];
  for (const item of list.slice(1)) {
    current = intersect(current, item);
    if (!current) return null;
  }
  return current;
}

/** 从 interval（单个区间或区间数组）中挖掉 subs（自动合并），返回剩余区间数组。 */
export function subtractMany(interval, subs) {
  const list = Array.isArray(interval) && interval.length && Array.isArray(interval[0])
    ? interval.map((item) => [...item])
    : (interval ? [[...interval]] : []);
  let remain = list;
  for (const sub of union(subs)) {
    const next = [];
    for (const part of remain) {
      const cut = intersect(part, sub);
      if (!cut) {
        next.push(part);
        continue;
      }
      if (cut[0] > part[0]) next.push([part[0], cut[0]]);
      if (part[1] > cut[1]) next.push([cut[1], part[1]]);
    }
    remain = next;
  }
  return union(remain);
}

/** 两侧各侵蚀 u 米；侵蚀为空时返回 null。 */
export function erode(interval, u) {
  if (!interval) return null;
  const amount = Number(u) || 0;
  const next = [interval[0] + amount, interval[1] - amount];
  return next[1] > next[0] ? next : null;
}

/** 对称差：在任一区间出现但不属于公共交集的部分。 */
export function symmetricDifference(intervals) {
  const common = intersectAll(intervals);
  const result = [];
  for (const interval of union(intervals)) {
    result.push(...subtractMany(interval, common ? [common] : []));
  }
  return union(result);
}

export function clip(interval, bound) {
  return intersect(interval, bound);
}

export function clipMany(intervals, bound) {
  return union(intervals.map((item) => intersect(item, bound)).filter(Boolean));
}

export function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
