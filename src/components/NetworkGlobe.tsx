import { useEffect, useRef } from "react";
// Latitude bands sampled from Natural Earth 1:110m land, public domain.
// Each row is [latitude, angular step, ...pairs of land interval boundaries].
import landDots from "../lib/landBands.json";

export default function NetworkGlobe({ refreshing }: { refreshing: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const ping = useRef<() => void>();
  useEffect(() => {
    if (!ref.current) return;
    const scene = drawGlobe(ref.current);
    ping.current = scene.ping;
    return scene.dispose;
  }, []);
  useEffect(() => {
    if (refreshing) ping.current?.();
  }, [refreshing]);
  return <canvas className="planet" ref={ref} aria-hidden="true" />;
}

function drawGlobe(el: HTMLCanvasElement) {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const ctx = el.getContext("2d")!,
    pi = Math.PI,
    rad = pi / 180;
  const bg = document.createElement("canvas"),
    g = bg.getContext("2d")!;
  let w = 0,
    h = 0,
    r = 0,
    x = 0,
    y = 0,
    frame = 0,
    offset = 0,
    aim = 0,
    velocity = 0,
    begin = 0,
    until = 0;
  const disk = (
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    r: number,
    fill: string | CanvasGradient,
  ) => {
    c.beginPath();
    c.arc(x, y, r, 0, pi * 2);
    c.fillStyle = fill;
    c.fill();
  };
  const gradient = (
    c: CanvasRenderingContext2D,
    x: number,
    y: number,
    r: number,
    colors: [number, string][],
  ) => {
    const j = c.createRadialGradient(x, y, 0, x, y, r);
    colors.forEach(([p, v]) => j.addColorStop(p, v));
    return j;
  };
  function project(lon: number, lat: number) {
    let a = rad * (lon - 104 - offset),
      b = rad * lat,
      tilt = 9 * rad;
    let u = Math.cos(b) * Math.sin(a),
      v =
        Math.sin(b) * Math.cos(tilt) -
        Math.cos(b) * Math.cos(a) * Math.sin(tilt);
    let depth =
      Math.sin(b) * Math.sin(tilt) + Math.cos(b) * Math.cos(a) * Math.cos(tilt);
    return [
      x + (u * 0.964 + v * 0.266) * r,
      y + (u * 0.266 - v * 0.964) * r,
      depth,
    ];
  }
  function backdrop() {
    g.clearRect(0, 0, w, h);
    let seed = 41;
    const ran = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    disk(
      g,
      x - 12,
      y,
      r * 1.6,
      gradient(g, x - 12, y, r * 1.6, [
        [0, "#477bff"],
        [0.5, "#478affaa"],
        [0.64, "#386fff40"],
        [0.79, "#345eff15"],
        [1, "#376eff00"],
      ]),
    );
    for (let i = 0; i < 170; i++)
      disk(
        g,
        ran() * w,
        ran() * h,
        0.2 + ran() * 0.62,
        "rgba(177,205,255," + ran() * 0.56 + ")",
      );
    disk(
      g,
      x,
      y,
      r * 1.15,
      gradient(g, x, y, r * 1.15, [
        [0, "#0000"],
        [0.84, "#0000"],
        [0.87, "#98d4ff94"],
        [0.885, "#548fff51"],
        [0.95, "#3f6eff0f"],
        [1, "#437aff00"],
      ]),
    );
    g.save();
    disk(
      g,
      x,
      y,
      r,
      gradient(g, x, y, r, [
        [0, "#0d1936"],
        [0.47, "#13244c"],
        [0.8, "#214489"],
        [0.94, "#3976d4"],
        [0.99, "#639eff"],
        [1, "#b6e1ff"],
      ]),
    );
    g.clip();
    disk(
      g,
      x + r * 0.38,
      y - r * 0.45,
      r * 1.1,
      gradient(g, x + r * 0.38, y - r * 0.45, r * 1.1, [
        [0, "#132040e0"],
        [0.45, "#172e603c"],
        [1, "#14275300"],
      ]),
    );
    for (let i = 0; i < 2; i++)
      for (let j = i ? -90 : -180; j <= (i ? 90 : 180); j += 15) {
        g.beginPath();
        let started = false;
        for (let k = -180; k <= 180; k += 2) {
          if (!i && Math.abs(k) > 90) continue;
          let [a, b, z] = project(i ? k : j, i ? j : k);
          if (z < 0) {
            started = false;
            continue;
          }
          if (!started) g.moveTo(a, b);
          else g.lineTo(a, b);
          started = true;
        }
        g.lineWidth = 0.55;
        g.strokeStyle = "#8ab8ff38";
        g.stroke();
      }
    for (const [lat, step, ...edges] of landDots) {
      for (let i = 0; i < edges.length; i += 2)
        for (let j = edges[i]; j < edges[i + 1]; j++) {
          let [a, b, z] = project((j + 0.5) * step, lat);
          if (z < 0.05 || b > h + 3 || a < 0 || a > w) continue;
          let t = Math.min(
            1,
            0.33 + ran() * 0.36 + Math.max(0, 1 - b / h) * 0.4,
          );
          disk(
            g,
            a,
            b,
            Math.max(0.44, Math.min(1.45, r * 0.0055) * Math.pow(z, 0.43)),
            "rgba(149,200,255," + t + ")",
          );
        }
    }
    g.restore();
    let fade = g.createLinearGradient(0, 0, 0, h);
    fade.addColorStop(0, "#0e162400");
    fade.addColorStop(0.46, "#10182a12");
    fade.addColorStop(1, "#0e172b99");
    g.fillStyle = fade;
    g.fillRect(0, 0, w, h);
  }
  function paint(progress = 0) {
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(bg, 0, 0, w, h);
    const [a, b] = project(115, 36);
    const routes = [
      [12, 51, 0.47],
      [48, 26, 0.33],
      [141, 29, 0.19],
      [164, 52, 0.36],
      [95, 16, 0.14],
    ];
    routes.forEach(([lon, lat, bend], i) => {
      let [c, d] = project(lon, lat),
        mx = (a + c) * 0.5,
        my = Math.min(b, d) - r * bend;
      const path = (t: number) => [
        a * (1 - t) ** 2 + 2 * mx * (1 - t) * t + c * t * t,
        b * (1 - t) ** 2 + 2 * my * (1 - t) * t + d * t * t,
      ];
      let col = ctx.createLinearGradient(a, b, c, d);
      col.addColorStop(0, "#a8ccffed");
      col.addColorStop(0.45, i % 2 ? "#72a2f6b3" : "#93caffdf");
      col.addColorStop(1, "#70a9ff9c");
      ctx.beginPath();
      ctx.moveTo(a, b);
      ctx.quadraticCurveTo(mx, my, c, d);
      ctx.strokeStyle = col;
      ctx.lineWidth = i % 2 ? 0.85 : 1.1;
      ctx.stroke();
      disk(
        ctx,
        c,
        d,
        8,
        gradient(ctx, c, d, 8, [
          [0, "#72bcffb0"],
          [1, "#4297ff00"],
        ]),
      );
      disk(ctx, c, d, 1.8, "#c4e8ff");
      if (i % 2 === 0) {
        let t = (0.26 + i * 0.246 + progress) % 1;
        let [p, q] = path(t);
        disk(
          ctx,
          p,
          q,
          5,
          gradient(ctx, p, q, 5, [
            [0, "#c4eaffcf"],
            [1, "#689bff00"],
          ]),
        );
        disk(ctx, p, q, 1.45, "#f2fcff");
      }
    });
    disk(
      ctx,
      a,
      b,
      20,
      gradient(ctx, a, b, 20, [
        [0, "#e1f6ff"],
        [0.23, "#77c2ffd6"],
        [1, "#4f99ff00"],
      ]),
    );
    disk(ctx, a, b, 3.3, "#fff");
    ctx.beginPath();
    ctx.arc(a, b, 7, 0, 2 * pi);
    ctx.strokeStyle = "#c1eaffab";
    ctx.lineWidth = 1;
    ctx.stroke();
    if (progress > 0 && progress < 1) {
      ctx.beginPath();
      ctx.arc(a, b, 8 + progress * 42, 0, 2 * pi);
      ctx.strokeStyle = "rgba(170,227,255," + (1 - progress) + ")";
      ctx.stroke();
    }
  }
  function size() {
    const scale = Math.min(3, Math.max(2, window.devicePixelRatio || 1));
    w = el.clientWidth;
    h = el.clientHeight;
    if (!w || !h) return;
    r = Math.min(w * 0.398, h * 1.12);
    x = w * 0.61;
    y = r + h * 0.145;
    for (const t of [ctx, g]) {
      t.canvas.width = Math.round(w * scale);
      t.canvas.height = Math.round(h * scale);
      t.setTransform(scale, 0, 0, scale, 0, 0);
    }
    backdrop();
    paint();
  }
  const tick = (time: number) => {
    const dt = Math.min(1, Math.max(0, (time - begin) / 1150));
    velocity = (velocity + (aim - offset) * 0.105) * 0.6;
    offset += velocity;
    if (Math.abs(velocity) > 0.001) backdrop();
    paint(dt < 1 ? dt * dt * (3 - 2 * dt) : 0);
    frame = 0;
    if (Math.abs(offset - aim) > 0.01 || time < until)
      frame = requestAnimationFrame(tick);
  };
  function move(v: number) {
    if (reduce.matches) return;
    aim = v;
    if (!frame) frame = requestAnimationFrame(tick);
  }
  el.onpointermove = (e) => move((e.offsetX / w - 0.5) * 9);
  el.onpointerleave = () => move(0);
  const ping = () => {
    begin = performance.now();
    until = begin + 1200;
    move(0);
  };
  const observer = new ResizeObserver(size);
  observer.observe(el);
  size();
  return {
    ping,
    dispose: () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      el.onpointerleave = null;
      el.onpointermove = null;
    },
  };
}
