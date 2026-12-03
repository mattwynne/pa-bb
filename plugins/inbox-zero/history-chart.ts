export function countAxis(maximum: number) {
  const span = Math.max(1, maximum / 4);
  const magnitude = 10 ** Math.floor(Math.log10(span));
  const fraction = span / magnitude;
  const step = (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10) * magnitude;
  const max = Math.max(step, Math.ceil(maximum / step) * step);
  const ticks = Array.from({ length: Math.round(max / step) + 1 }, (_, index) => step * index);
  return { max, ticks };
}
