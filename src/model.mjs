// The model: 14 inputs, 16 hidden units and 1 output, in plain JavaScript.
const Q = 16, q = (x) => BigInt(Math.round(x * 2 ** Q));
const hx = (n) => n.toString(16).padStart(2, "0");
const push = (v) => {
  v = BigInt(v);
  if (v === 0n) return "5f";
  let h = v.toString(16);
  if (h.length % 2) h = "0" + h;
  return hx(95 + h.length / 2) + h;
};

// layers: [{ W: [[..]], b: [..] }], with ReLU between the layers. Whole numbers, so every machine gets the same result

function quant(layers) {
  return layers.map((l) => ({ W: l.W.map((r) => r.map(q)), b: l.b.map((x) => BigInt(Math.round(x * 2 ** (2 * Q)))) }));
}

function run(ql, x) {
  let v = x;
  ql.forEach((l, k) => {
    v = l.W.map((r, i) => {
      let s = l.b[i];
      r.forEach((w, j) => s += w * v[j]);
      s >>= BigInt(Q);
      return k < ql.length - 1 && s < 0n ? 0n : s;
    });
  });
  return v[0];
}

// The same model as EVM bytecode. The input is int256 values at scale 2^16

function compile(ql) {
  let c = "";
  let inOff = null;
  ql.forEach((l, k) => {
    const base = k % 2 * 4096;
    l.W.forEach((r, i) => {
      const b = l.b[i];
      c += b >= 0n ? push(b) : push(-b) + "5f03";
      r.forEach((w, j) => {
        if (w === 0n) return;
        const ld = inOff === null ? push(32 * j) + "35" : push(inOff + 32 * j) + "51";
        const a = w < 0n ? -w : w;
        c += ld + push(a) + "02";
        c += w < 0n ? "9003" : "01";
      });
      c += push(Q) + "1d";
      if (k < ql.length - 1) c += "805f1202";
      c += push(base + 32 * i) + "52";
    });
    inOff = base;
  });
  return "0x" + c + "6020" + push(inOff) + "f3";
}

// Turn an action into 8 inputs between 0 and 1
const lim = (v) => Math.round(Math.min(1, Math.max(0, v)) * 1e4) / 1e4;

function read(a) {
  if (!a.unlimited && !(Number(a.amountUsd) >= 0)) throw new Error("amountUsd is required");
  for (const k of ["tokenAgeDays", "feeUsd", "slippagePct", "hour"]) if (a[k] != null && !(Number(a[k]) >= 0)) throw new Error(k + " must be a number of 0 or more");
  return [lim(a.unlimited ? 1 : Math.log(Math.max(a.amountUsd, 5) / 5) / Math.log(1e3)), a.newAddress ? 1 : 0, a.newApp ? 1 : 0, a.tokenAgeDays == null ? 0 : lim(1 - Math.log(+a.tokenAgeDays + 1) / Math.log(366)), a.unlimited ? 1 : 0, lim((a.feeUsd || 0) / 12), lim((a.slippagePct || 0) / 5), a.hour != null && (a.hour >= 22 || a.hour < 6) ? 1 : 0];
}
const ints = (x) => x.map((v) => BigInt(Math.round(v * 65536)));
const score = (layers, x) => run(quant(layers), ints(x));
const rng = (s) => () => {
  s = s + 1831565813 | 0;
  let t = Math.imul(s ^ s >>> 15, 1 | s);
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
  return ((t ^ t >>> 14) >>> 0) / 4294967296;
};

// Train from the given weights. Weights are stored for inputs from 0 to 1 and trained on centred inputs

function learn(layers, ex, seed, passes = 120, lr = 0.05) {
  const r = rng(seed), v = [...layers[1].W[0]];
  let c = layers[1].b[0];
  const w = layers[0].W.map((q2) => [...q2]), b = layers[0].b.map((q2, i) => q2 + w[i].reduce((s, a) => s + a / 2, 0)), h = new Float64Array(v.length);
  for (let k = passes * ex.length; k--; ) {
    const { x, y } = ex[Math.floor(r() * ex.length)];
    let o = c;
    for (let i = 0; i < v.length; i++) {
      let s = b[i];
      for (let j = 0; j < x.length; j++) s += w[i][j] * (x[j] - 0.5);
      h[i] = s > 0 ? s : 0;
      o += h[i] * v[i];
    }
    const g = 1 / (1 + Math.exp(-o)) - y;
    for (let i = 0; i < v.length; i++) {
      const q2 = g * v[i];
      v[i] -= lr * (g * h[i] + 1e-3 * v[i]);
      if (h[i] > 0) {
        for (let j = 0; j < x.length; j++) w[i][j] -= lr * (q2 * (x[j] - 0.5) + 1e-3 * w[i][j]);
        b[i] -= lr * q2;
      }
    }
    c -= lr * g;
  }
  const f = (a) => +a.toFixed(6);
  return [{ W: w.map((q2) => q2.map(f)), b: b.map((q2, i) => f(q2 - w[i].reduce((s, a) => s + a / 2, 0))) }, { W: [v.map(f)], b: [f(c)] }];
}
export {
  Q,
  compile,
  ints,
  learn,
  push,
  q,
  quant,
  read,
  rng,
  run,
  score
};
