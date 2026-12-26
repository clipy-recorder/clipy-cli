/**
 * The website the speed test uses. Five everyday tasks on made-up shops and
 * timetables, served with the waits a real site has: the page itself, answers
 * that arrive later, pictures, and one slow counter script that has nothing to
 * do with the content.
 */

import { createServer } from "node:http";

const PAGE_MS = 120;
const DATA_MS = 350;
const PICTURE_MS = 250;
const COUNTER_MS = 2_000;

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

const page = (title, body, script = "") => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px/1.5 sans-serif;margin:24px}nav a{margin-right:12px}.card{display:inline-block;width:200px;margin:8px;vertical-align:top}[hidden]{display:none}</style></head>
<body><nav>${Array.from({ length: 30 }, (_, i) => `<a href="/section/${i}">Section ${i}</a>`).join(" ")}</nav>${body}
<script>${script}</script><script async src="/counter.js"></script></body></html>`;

const BOOKS = ["The Quiet Harbour", "Salt and Maps", "A Year of Rain", "Winter Orchard"];
const books = () => page("Bookshop", `<h1>Travel books</h1>${Array.from({ length: 40 }, (_, i) =>
  `<div class="card"><img src="/picture/${i}.gif" width="120" height="160" alt=""><h3><a href="/book/${i}">${BOOKS[i % 4]} ${i + 1}</a></h3><p>£${(12.4 + i).toFixed(2)}</p><button>Add to basket</button></div>`).join("")}`);
const news = () => page("News", `<h1>Top stories</h1><ol>${Array.from({ length: 30 }, (_, i) =>
  `<li><a href="/item/${i}">Story number ${i + 1} about something new</a> <span>${300 - i * 7} points</span> <a href="/user/${i}">writer${i}</a> <a href="/item/${i}#c">${90 - i} comments</a></li>`).join("")}</ol>`);
const shelf = () => page("Shelf", `<h1>Tall shelf, white</h1>${Array.from({ length: 8 }, (_, i) => `<img src="/picture/s${i}.gif" width="200" height="150" alt="Shelf view ${i + 1}">`).join("")}
  <p>£79</p><button id="m">Measurements</button><div id="panel" role="dialog" aria-label="Measurements" hidden><p>Width 77 cm</p><button id="p">Packaging</button><div id="boxes" hidden></div></div>`,
  `m.onclick=()=>{panel.hidden=false};p.onclick=async()=>{const r=await fetch('/data/boxes');boxes.textContent=await r.text();boxes.hidden=false}`);
const trains = () => page("Trains", `<h1>Live departures</h1><label for="s">Search station</label> <input id="s" autocomplete="off"><ul id="list" role="listbox" aria-label="Stations"></ul>
  <button id="go" type="button">Show trains</button><div id="out"></div>`,
  `let n=0;s.oninput=async()=>{const mine=++n;const r=await (await fetch('/data/stations?q='+encodeURIComponent(s.value))).json();if(mine!==n)return;list.innerHTML='';
    for(const name of r){const li=document.createElement('li');li.setAttribute('role','option');li.textContent=name;li.style.cursor='pointer';li.onclick=()=>{s.value=name;list.innerHTML=''};list.append(li)}};
   go.onclick=async()=>{const r=await fetch('/data/trains?from='+encodeURIComponent(s.value));out.innerHTML=await r.text()}`);
const filings = (query) => page("Filings", `<h1>Company filings</h1><form action="/filings"><label for="q">Search companies</label> <input id="q" name="q" type="search" value="${query}"></form>
  ${query ? `<h2>Results for ${query}</h2><table>${Array.from({ length: 40 }, (_, i) => `<tr><td>10-Q</td><td>2026-0${1 + (i % 9)}-11</td><td><a href="/doc/${i}">Quarterly report ${i + 1}</a></td></tr>`).join("")}</table>` : ""}`);

export async function startSpeedSite() {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://site");
    const send = async (wait, type, body) => {
      await sleep(wait);
      res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
      res.end(body);
    };
    const html = (body) => send(PAGE_MS, "text/html; charset=utf-8", body);
    if (url.pathname.startsWith("/picture/")) return send(PICTURE_MS, "image/gif", PIXEL);
    switch (url.pathname) {
      case "/counter.js": return send(COUNTER_MS, "text/javascript", "window.counted=true");
      case "/books": return html(books());
      case "/news": return html(news());
      case "/shelf": return html(shelf());
      case "/trains": return html(trains());
      case "/filings": return html(filings((url.searchParams.get("q") ?? "").replace(/[^\w ]/g, "")));
      case "/data/boxes": return send(DATA_MS, "text/plain", "Longest box 149 cm, 21 kg");
      case "/data/stations": return send(DATA_MS / 2, "application/json", JSON.stringify(["Northgate", "Northgate Park", "North Quay"]));
      case "/data/trains": return send(DATA_MS, "text/html", `<h2>From ${(url.searchParams.get("from") ?? "").replace(/[^\w ]/g, "")}</h2><ul>${Array.from({ length: 12 }, (_, i) => `<li>14:${10 + i * 3} to Eastwick, platform ${1 + (i % 6)}</li>`).join("")}</ul>`);
      default: return send(PAGE_MS, "text/html", page("Other", "<h1>Other page</h1>"));
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => (server.closeAllConnections(), server.close(done))) };
}

/**
 * What each task does, in the words an agent uses. `steps` is everything after
 * the first address; `answer` has to be on the page at the end.
 */
export const TASKS = [
  { name: "book prices", path: "/books", steps: [], answer: "£12.40" },
  { name: "top story", path: "/news", steps: [], answer: "Story number 1 " },
  { name: "box sizes", path: "/shelf", steps: [{ do: "click", role: "button", name: "Measurements" }, { do: "click", role: "button", name: "Packaging" }], answer: "Longest box 149 cm" },
  {
    name: "departures", path: "/trains", answer: "platform 1",
    steps: [{ do: "fill", role: "textbox", name: "Search station", text: "North" }, { do: "click", role: "option", name: "Northgate" }, { do: "click", role: "button", name: "Show trains" }],
  },
  { name: "filings", path: "/filings", steps: [{ do: "fill", role: "searchbox", name: "Search companies", text: "Applewood" }, { do: "press", role: "searchbox", name: "Search companies", key: "Enter" }], answer: "Results for Applewood" },
];

/** Public pages, read once per run and nothing more. */
export const LIVE = [
  { name: "live: Books to Scrape prices", url: "https://books.toscrape.com/", steps: [{ do: "click", role: "link", name: "Travel" }], answer: "£" },
  { name: "live: Hacker News top post", url: "https://news.ycombinator.com/", steps: [], answer: "points" },
  { name: "live: MBTA alerts", url: "https://www.mbta.com/alerts/subway", steps: [], answer: "Subway" },
  { name: "live: Met Office London", url: "https://weather.metoffice.gov.uk/forecast/gcpvj0v07", steps: [], answer: "London" },
];
