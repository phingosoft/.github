#!/usr/bin/env node
// Counts commits per month across every repo in the org (private ones included)
// and renders profile/assets/activity.svg. Only monthly totals end up in the
// image — no repo names, messages or authors.
//
//   GITHUB_TOKEN=<token with repo scope> node scripts/activity.mjs
//
// Env: ORG (default phingosoft), MONTHS (default 12), TZ_OFFSET hours (default 7, Bangkok)

import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const ORG = process.env.ORG ?? "phingosoft";
const MONTHS = Number(process.env.MONTHS ?? 12);
const TZ_OFFSET = Number(process.env.TZ_OFFSET ?? 7);
const TOKEN = process.env.GITHUB_TOKEN;
const OUT = fileURLToPath(new URL("../profile/assets/activity.svg", import.meta.url));

if (!TOKEN) {
  console.error("GITHUB_TOKEN is required");
  process.exit(1);
}

async function gh(path) {
  const res = await fetch(path.startsWith("http") ? path : `https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "org-activity-chart",
    },
  });
  return res;
}

async function* paginate(path) {
  let url = path;
  while (url) {
    const res = await gh(url);
    if (res.status === 409) return; // empty repository
    if (!res.ok) throw new Error(`${res.status} ${await res.text()} (${url})`);
    yield* await res.json();
    const next = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/);
    url = next?.[1];
  }
}

// Month key in local (Bangkok) time, e.g. "2026-11"
const monthKey = (date) => {
  const d = new Date(date.getTime() + TZ_OFFSET * 3600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
};

function monthWindow() {
  const now = new Date(Date.now() + TZ_OFFSET * 3600_000);
  const keys = [];
  for (let i = MONTHS - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    keys.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`);
  }
  const [y, m] = keys[0].split("-").map(Number);
  const since = new Date(Date.UTC(y, m - 1, 1) - TZ_OFFSET * 3600_000);
  return { keys, since };
}

async function collect() {
  const { keys, since } = monthWindow();
  const commits = Object.fromEntries(keys.map((k) => [k, 0]));
  const repoSets = Object.fromEntries(keys.map((k) => [k, new Set()]));
  const seen = new Set(); // dedupe SHAs shared between forks/branches

  const repos = [];
  for await (const r of paginate(`/orgs/${ORG}/repos?type=all&per_page=100`)) repos.push(r);

  for (const repo of repos) {
    // For forks, ignore upstream history from before the fork was made.
    const from = repo.fork ? new Date(Math.max(since, new Date(repo.created_at))) : since;
    let n = 0;
    const branches = [];
    for await (const b of paginate(`/repos/${repo.full_name}/branches?per_page=100`)) branches.push(b.name);
    for (const branch of branches)
    for await (const c of paginate(
      `/repos/${repo.full_name}/commits?sha=${encodeURIComponent(branch)}&since=${from.toISOString()}&per_page=100`,
    )) {
      if (seen.has(c.sha)) continue;
      seen.add(c.sha);
      const login = c.author?.login ?? "";
      if (login.endsWith("[bot]") || c.commit.author?.name?.endsWith("[bot]")) continue;
      const key = monthKey(new Date(c.commit.author?.date ?? c.commit.committer.date));
      if (!(key in commits)) continue;
      commits[key]++;
      repoSets[key].add(repo.id);
      n++;
    }
    console.log(`${repo.private ? "🔒" : "🌐"} ${repo.name}: ${n}`);
  }

  const activeRepos = new Set(Object.values(repoSets).flatMap((s) => [...s])).size;
  return {
    months: keys.map((k) => ({ key: k, commits: commits[k], repos: repoSets[k].size })),
    activeRepos,
  };
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const label = (key) => {
  const [y, m] = key.split("-");
  return { mon: MONTH_NAMES[Number(m) - 1], yr: `'${y.slice(2)}` };
};
const fmt = (n) => n.toLocaleString("en-US");

function render({ months, activeRepos }) {
  const W = 1200, H = 440;
  const chart = { x: 70, y: 150, w: 1080, h: 210 };
  const max = Math.max(1, ...months.map((m) => m.commits));
  const niceMax = (() => {
    const step = 10 ** Math.floor(Math.log10(max));
    return Math.ceil(max / step) * step;
  })();
  const slot = chart.w / months.length;
  const barW = Math.min(56, slot * 0.58);

  const total = months.reduce((s, m) => s + m.commits, 0);
  const peak = months.reduce((a, b) => (b.commits > a.commits ? b : a));
  const done = months.slice(0, -1);
  const avg = Math.round(done.reduce((s, m) => s + m.commits, 0) / Math.max(1, done.length));
  const peakL = label(peak.key);

  const stats = [
    { k: "COMMITS", v: fmt(total), c: "#00f0ff" },
    { k: "AVG / MONTH", v: fmt(avg), c: "#7c5cff" },
    { k: "PEAK MONTH", v: `${peakL.mon} ${peakL.yr}`, c: "#ff2bd6" },
    { k: "ACTIVE REPOS", v: fmt(activeRepos), c: "#ffd166" },
  ];

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const y = chart.y + chart.h - t * chart.h;
    return `<line x1="${chart.x}" y1="${y}" x2="${chart.x + chart.w}" y2="${y}" class="gl"/>
    <text x="${chart.x - 12}" y="${y + 4}" class="axis" text-anchor="end">${fmt(Math.round(niceMax * t))}</text>`;
  }).join("\n    ");

  const bars = months.map((m, i) => {
    const h = m.commits === 0 ? 0 : Math.max(3, (m.commits / niceMax) * chart.h);
    const cx = chart.x + slot * i + slot / 2;
    const x = cx - barW / 2;
    const y = chart.y + chart.h - h;
    const l = label(m.key);
    const current = i === months.length - 1;
    const isPeak = m.key === peak.key && m.commits > 0;
    const delay = (i * 0.07).toFixed(2);
    return `<g>
      <rect class="bar" x="${x}" y="${y}" width="${barW}" height="${h}" rx="4"
        fill="${current ? "url(#barLive)" : "url(#bar)"}" ${isPeak ? 'filter="url(#glow)"' : ""}
        style="animation-delay:${delay}s"${current ? ' stroke="#00f0ff" stroke-dasharray="4 4" stroke-opacity=".8"' : ""}/>
      <text class="val${isPeak ? " peak" : ""}" x="${cx}" y="${y - 10}" text-anchor="middle" style="animation-delay:${(+delay + 0.6).toFixed(2)}s">${m.commits ? fmt(m.commits) : ""}</text>
      <text class="mon${current ? " live" : ""}" x="${cx}" y="${chart.y + chart.h + 26}" text-anchor="middle">${l.mon}</text>
      <text class="yr" x="${cx}" y="${chart.y + chart.h + 44}" text-anchor="middle">${current ? "● NOW" : l.yr}</text>
    </g>`;
  }).join("\n    ");

  const statBlocks = stats.map((s, i) => {
    const x = 70 + i * 275;
    return `<g transform="translate(${x} 74)">
      <rect width="4" height="44" fill="${s.c}"/>
      <text x="16" y="16" class="sk">${s.k}</text>
      <text x="16" y="42" class="sv" fill="${s.c}">${s.v}</text>
    </g>`;
  }).join("\n    ");

  const updated = new Date(Date.now() + TZ_OFFSET * 3600_000).toISOString().slice(0, 10);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="phingosoft commits per month, last ${months.length} months: ${months.map((m) => `${m.key} ${m.commits}`).join(", ")}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#05060f"/><stop offset=".55" stop-color="#0b0f24"/><stop offset="1" stop-color="#140a26"/>
    </linearGradient>
    <linearGradient id="bar" x1="0" y1="1" x2="0" y2="0">
      <stop offset="0" stop-color="#7c5cff" stop-opacity=".55"/><stop offset=".6" stop-color="#7c5cff"/><stop offset="1" stop-color="#ff2bd6"/>
    </linearGradient>
    <linearGradient id="barLive" x1="0" y1="1" x2="0" y2="0">
      <stop offset="0" stop-color="#00f0ff" stop-opacity=".25"/><stop offset="1" stop-color="#00f0ff" stop-opacity=".85"/>
    </linearGradient>
    <linearGradient id="edge" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#00f0ff"/><stop offset=".5" stop-color="#7c5cff"/><stop offset="1" stop-color="#ff2bd6"/>
    </linearGradient>
    <filter id="glow" x="-50%" y="-20%" width="200%" height="140%">
      <feGaussianBlur stdDeviation="5" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <style>
      text { font-family: 'JetBrains Mono','Fira Code','SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace; }
      .title { font-size: 15px; fill: #c9d1ff; letter-spacing: 4px; font-weight: 700; }
      .meta { font-size: 12px; fill: #5b6599; letter-spacing: 2px; }
      .sk { font-size: 11px; fill: #5b6599; letter-spacing: 3px; }
      .sv { font-size: 24px; font-weight: 800; }
      .gl { stroke: #7c5cff; stroke-opacity: .12; stroke-dasharray: 2 6; }
      .axis { font-size: 11px; fill: #3f4877; }
      .mon { font-size: 13px; fill: #9aa4d6; letter-spacing: 2px; font-weight: 700; }
      .mon.live { fill: #00f0ff; }
      .yr { font-size: 11px; fill: #4a5488; }
      .val { font-size: 13px; fill: #c9d1ff; font-weight: 700; animation: fade .4s ease-out both; }
      .val.peak { fill: #ff2bd6; }
      .bar { transform-box: fill-box; transform-origin: bottom; animation: grow .9s cubic-bezier(.2,.8,.2,1) both; }
      @keyframes grow { from { transform: scaleY(0); } }
      @keyframes fade { from { opacity: 0; } }
    </style>
  </defs>

  <rect width="${W}" height="${H}" rx="14" fill="url(#bg)"/>
  <rect x="0" y="0" width="${W}" height="2" fill="url(#edge)"/>

  <text x="70" y="44" class="title">// MONTHLY_ACTIVITY</text>
  <text x="${W - 50}" y="44" class="meta" text-anchor="end">COMMITS · ALL REPOS · UPDATED ${updated}</text>

    ${statBlocks}

    ${gridLines}

    ${bars}
</svg>
`;
}

const data = await collect();
console.table(data.months);
await writeFile(OUT, render(data));
console.log(`wrote ${OUT}`);
