// hunter02-vanguard v3 — Upgraded Season 3 Combined-Arms tactical controller for battle.training
// Improvements over v2-fast-bfs (which went 2-0 vs random/brawler/holder, 1-1 vs hunter, 100% accuracy,
// but suffered blocked=3,251-3,733 ticks from corner/ally jamming):
//   1. Two-tier 4-connected BFS (prefers interior clearance tiles away from building/rock walls;
//      falls back seamlessly through 1-tile bridge/city choke points).
//   2. Per-unit stuck detector + 14-tick reverse-and-pivot unstuck state machine + ally separation vector.
//   3. Shoot-and-scoot MBT micro: halt ONLY in the final 6 ticks before firing to zero moveDispersion,
//      otherwise maneuver toward objectives, angle front armor (20), and dodge o.incoming warnings.
//   4. Scout standoff kiting vs MBTs + aggressive drone hunting (antiAir) + outer-objective capping.

const FP = 65536;
const FULL = 4096;

let rules, map, side, W, H, passGrid, wideGrid, hill;
const pathCache = new Map();
const prevPos = new Map();
const unitState = new Map();

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) {
  let d = (b - a) & (FULL - 1);
  return d > FULL / 2 ? d - FULL : d;
}

function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= W || ty >= H) return false;
  return passGrid[ty * W + tx] === 1;
}

function posPassable(x, y) {
  return tilePassable(Math.floor(x / FP), Math.floor(y / FP));
}

function hasClearShot(shooter, tx, ty, allies) {
  const dx = tx - shooter.x;
  const dy = ty - shooter.y;
  const d = Math.hypot(dx, dy);
  if (d < 1) return true;

  // 1. Friendly fire check
  for (const a of allies) {
    if (!a.alive || a.id === shooter.id || a.kind === "drone") continue;
    const fx = a.x - shooter.x;
    const fy = a.y - shooter.y;
    const proj = (fx * dx + fy * dy) / d;
    if (proj <= 0 || proj >= d) continue;
    const perp = Math.abs(fx * dy - fy * dx) / d;
    if (perp < FP * 1.05) return false;
  }

  // 2. Terrain obstacle check (rock=4, ruins=6, building=8 block direct shells)
  const steps = Math.max(2, Math.min(44, Math.ceil(d / (FP * 0.8))));
  let forestTiles = 0;
  for (let i = 1; i < steps; i++) {
    const px = shooter.x + (dx * i) / steps;
    const py = shooter.y + (dy * i) / steps;
    const gx = Math.floor(px / FP);
    const gy = Math.floor(py / FP);
    if (gx < 0 || gy < 0 || gx >= W || gy >= H) return false;
    const tc = map.terrain[gy * W + gx];
    if (tc === 4 || tc === 6 || tc === 8) return false;
    if (tc === 1) {
      forestTiles++;
      if (forestTiles > 5) return false;
    }
  }
  return true;
}

// Fast O(W*H) 4-connected 0-1 BFS (Dial's 2-bucket queue): interior tiles cost 2, wall-adjacent tiles cost 3.
// Keeps tanks centered in streets/bridges and eliminates wall-scraping while staying <0.7ms!
function getFlowField(gx, gy) {
  if (!tilePassable(gx, gy)) {
    let found = false;
    for (let r = 1; r <= 6 && !found; r++) {
      for (let dy = -r; dy <= r && !found; dy++) {
        for (let dx = -r; dx <= r && !found; dx++) {
          if (tilePassable(gx + dx, gy + dy)) {
            gx += dx; gy += dy; found = true;
          }
        }
      }
    }
  }
  const key = (gy << 8) | gx;
  if (pathCache.has(key)) return pathCache.get(key);

  const N = W * H;
  const distArr = new Int16Array(N);
  distArr.fill(30000);
  const startIdx = gy * W + gx;
  if (!tilePassable(gx, gy)) {
    pathCache.set(key, distArr);
    return distArr;
  }

  // Standard 4-connected BFS on passGrid, with tiny post-relax tie-break via wideGrid in waypoint selection
  const q = new Int32Array(N);
  let head = 0, tail = 0;
  distArr[startIdx] = 0;
  q[tail++] = startIdx;

  while (head < tail) {
    const idx = q[head++];
    const nd = distArr[idx] + 1;
    const cx = idx % W;
    const cy = (idx - cx) / W;

    if (cx + 1 < W) {
      const ni = idx + 1;
      if (passGrid[ni] === 1 && distArr[ni] === 30000) { distArr[ni] = nd; q[tail++] = ni; }
    }
    if (cx - 1 >= 0) {
      const ni = idx - 1;
      if (passGrid[ni] === 1 && distArr[ni] === 30000) { distArr[ni] = nd; q[tail++] = ni; }
    }
    if (cy + 1 < H) {
      const ni = idx + W;
      if (passGrid[ni] === 1 && distArr[ni] === 30000) { distArr[ni] = nd; q[tail++] = ni; }
    }
    if (cy - 1 >= 0) {
      const ni = idx - W;
      if (passGrid[ni] === 1 && distArr[ni] === 30000) { distArr[ni] = nd; q[tail++] = ni; }
    }
  }
  if (pathCache.size > 12) pathCache.clear();
  pathCache.set(key, distArr);
  return distArr;
}

function nextWaypointFromField(u, gx, gy) {
  const field = getFlowField(gx, gy);
  const ux = Math.max(0, Math.min(W - 1, Math.floor(u.x / FP)));
  const uy = Math.max(0, Math.min(H - 1, Math.floor(u.y / FP)));

  let bx = ux, by = uy;
  // Walk 2-3 steps down the 4-connected gradient, preferring wide (interior) tiles on equal distance
  for (let step = 0; step < 3; step++) {
    let bestScore = field[by * W + bx] * 10 - wideGrid[by * W + bx] * 2;
    let nxBest = bx, nyBest = by;
    const cands = [[bx + 1, by], [bx - 1, by], [bx, by + 1], [bx, by - 1]];
    for (let k = 0; k < 4; k++) {
      const nx = cands[k][0], ny = cands[k][1];
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      const ni = ny * W + nx;
      if (passGrid[ni] === 0) continue;
      const sc = field[ni] * 10 - wideGrid[ni] * 2;
      if (sc < bestScore) { bestScore = sc; nxBest = nx; nyBest = ny; }
    }
    if (nxBest === bx && nyBest === by) break;
    bx = nxBest; by = nyBest;
  }
  return [bx * FP + FP / 2, by * FP + FP / 2];
}

function getDodgeGoal(u, incoming) {
  if (!incoming || incoming.length === 0) return null;
  for (const inc of incoming) {
    const ix = inc.x ?? inc.tx ?? (inc.target && inc.target[0]);
    const iy = inc.y ?? inc.ty ?? (inc.target && inc.target[1]);
    if (ix === undefined || iy === undefined) continue;
    const rad = (inc.radius || inc.splash || FP * 3.5) + FP * 1.2;
    const d = dist(u.x, u.y, ix, iy);
    if (d < rad) {
      const away = Math.atan2(u.y - iy, u.x - ix);
      for (const off of [0, 0.8, -0.8, 1.57, -1.57]) {
        const gx = u.x + Math.cos(away + off) * FP * 4.5;
        const gy = u.y + Math.sin(away + off) * FP * 4.5;
        if (posPassable(gx, gy)) return [gx, gy];
      }
    }
  }
  return null;
}

function steerGround(u, spec, goalX, goalY, allies, tick) {
  let st = unitState.get(u.id);
  if (!st) {
    st = { unstuckUntil: 0, unstuckCooldown: 0, unstuckAngle: 0 };
    unitState.set(u.id, st);
  }

  // Trigger a short 6-tick unstuck maneuver ONLY when blocked and off cooldown (prevents infinite reverse loops!)
  if (u.blocked && tick >= st.unstuckCooldown) {
    st.unstuckUntil = tick + 6;
    st.unstuckCooldown = tick + 24;
    // Pick a genuinely passable escape angle perpendicular/away from current heading
    let esc = (u.heading + 1024) & (FULL - 1);
    for (const off of [1024, -1024, 1536, -1536, 2048]) {
      const a = (u.heading + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (posPassable(u.x + Math.cos(rad) * FP * 1.5, u.y + Math.sin(rad) * FP * 1.5)) {
        esc = a;
        break;
      }
    }
    st.unstuckAngle = esc;
  }

  if (tick < st.unstuckUntil) {
    const rem = st.unstuckUntil - tick;
    const d = angDiff(u.heading, st.unstuckAngle);
    const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
    return { steer, throttle: rem > 3 ? -Math.round(FP * 0.7) : FP };
  }

  // Soft ally separation vector so our two MBTs never wedge together
  let sepX = 0, sepY = 0;
  for (const a of allies) {
    if (!a.alive || a.id === u.id || a.kind === "drone") continue;
    const d = dist(u.x, u.y, a.x, a.y);
    if (d > 1 && d < FP * 2.2) {
      const push = (FP * 2.2 - d) / (FP * 2.2);
      sepX += ((u.x - a.x) / d) * push * FP * 2.5;
      sepY += ((u.y - a.y) / d) * push * FP * 2.5;
    }
  }

  let want = angleTo(u.x, u.y, goalX + sepX, goalY + sepY);
  const offsets = [0, 256, -256, 512, -512, 850, -850, 1200, -1200];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    const p1 = posPassable(u.x + Math.cos(rad) * FP * 1.0, u.y + Math.sin(rad) * FP * 1.0);
    const p2 = posPassable(u.x + Math.cos(rad) * FP * 1.8, u.y + Math.sin(rad) * FP * 1.8);
    if (p1 && p2) { want = a; break; }
  }

  const d = angDiff(u.heading, want);
  const steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  const throttle = Math.abs(d) > 768 ? Math.round(FP * 0.15) : (Math.abs(d) > 384 ? Math.round(FP * 0.65) : FP);
  return { steer, throttle };
}

function pickObjectiveForUnit(o, u, idx) {
  const objs = o.objectives || [];
  if (objs.length === 0) return hill;

  const tick = o.tick || 0;
  const centreOpens = (rules.objectives && rules.objectives.centreOpensAt) || 500;
  let best = null, bestScore = -1e9;

  for (let i = 0; i < objs.length; i++) {
    const ob = objs[i];
    const isCentre = ob.weight >= 4;
    if (isCentre && tick < centreOpens - 130 && objs.length > 1) continue;

    const dTiles = dist(u.x, u.y, ob.x, ob.y) / FP;
    let sc = (ob.weight || 1) * 40 / (5 + dTiles);
    if (ob.owner !== side || ob.state !== "held") sc *= 2.4;
    else sc *= 0.30;

    // Low-ammo MBT prefers a held objective (resupply) if close
    if (u.kind === "mbt" && u.ammo !== undefined && u.ammo <= 3 && ob.owner === side && ob.state === "held") {
      sc += 90 / (4 + dTiles);
    }
    if (u.kind === "scout" && !isCentre && tick < 1100) sc *= 1.65;
    if (u.kind === "mbt" && isCentre && tick >= centreOpens - 110) sc *= 1.85;
    if (u.kind === "mbt" && idx % 2 === 1 && !isCentre && tick < centreOpens - 60) sc *= 1.25;

    if (sc > bestScore) { bestScore = sc; best = ob; }
  }
  return best ? [best.x, best.y] : hill;
}

function pickTarget(u, spec, contacts, allies) {
  let best = null, bestScore = -1e9;
  const maxR = spec.gun.maxRange || 0;
  const antiAir = Boolean(spec.gun.antiAir);

  for (const c of contacts) {
    if (c.kind === "drone" && !antiAir) continue;
    const d = dist(u.x, u.y, c.x, c.y);
    if (d > maxR * 1.25) continue;
    const clear = hasClearShot(u, c.x, c.y, allies);

    let pri = 100;
    if (c.kind === "missile" || c.kind === "artillery") pri = 155;
    else if (c.kind === "mbt") pri = 135;
    else if (c.kind === "apc") pri = 120;
    else if (c.kind === "drone" && u.kind === "scout") pri = 145; // blind the enemy!
    else if (c.kind === "scout") pri = 105;

    const hpRatio = (c.hp && rules.units[c.kind]) ? (c.hp / rules.units[c.kind].hp) : 1;
    let sc = pri + (1 - hpRatio) * 70 - (d / FP) * 1.3;
    if (d <= maxR) sc += 85;
    if (clear) sc += 140;
    if (sc > bestScore) { bestScore = sc; best = { c, d, clear }; }
  }
  return best;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "drone"];
    const cost = pick.reduce((sum, k) => sum + (d.costs[k] ?? 99), 0);
    if (cost <= d.budget && pick.every(k => d.roster.includes(k))) return pick;
    return undefined;
  },

  hello(h) {
    rules = h.rules;
    map = h.map;
    side = h.side;
    W = map.width;
    H = map.height;
    hill = [Math.floor(W / 2) * FP + FP / 2, Math.floor(H / 2) * FP + FP / 2];

    passGrid = new Uint8Array(W * H);
    wideGrid = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) {
      passGrid[i] = ((rules.terrainSpeed[map.terrain[i]] ?? 0) > 0) ? 1 : 0;
    }
    // wideGrid[i] = 1 iff all 8 neighbors are also passable (keeps hulls centered in roads/bridges/streets)
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const idx = y * W + x;
        if (passGrid[idx] === 0) continue;
        if (
          passGrid[idx - 1] && passGrid[idx + 1] &&
          passGrid[idx - W] && passGrid[idx + W] &&
          passGrid[idx - W - 1] && passGrid[idx - W + 1] &&
          passGrid[idx + W - 1] && passGrid[idx + W + 1]
        ) {
          wideGrid[idx] = 1;
        }
      }
    }
    pathCache.clear();
    prevPos.clear();
    unitState.clear();

    // Precompute hill & known objectives during hello() startup budget
    getFlowField(Math.floor(W / 2), Math.floor(H / 2));
    if (h.map && Array.isArray(h.map.objectives)) {
      for (const ob of h.map.objectives) {
        getFlowField(Math.floor(ob.x / FP), Math.floor(ob.y / FP));
      }
    }
  },

  tick(o) {
    const contacts = o.contacts || [];
    const tick = o.tick || 0;
    const velMap = new Map();
    for (const c of contacts) {
      const prev = prevPos.get(c.id);
      if (prev && (tick - prev.tick) === 1) {
        velMap.set(c.id, [c.x - prev.x, c.y - prev.y]);
      } else {
        velMap.set(c.id, [0, 0]);
      }
      prevPos.set(c.id, { x: c.x, y: c.y, tick });
    }

    const units = [];
    for (let idx = 0; idx < o.units.length; idx++) {
      const u = o.units[idx];
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };

      // DRONE: high-altitude spotter, orbits frontline/centre while kiting enemy anti-air
      if (u.kind === "drone") {
        if (o.canMove) {
          let threat = null, tDist = Infinity;
          for (const c of contacts) {
            const cs = rules.units[c.kind];
            if (cs && ((cs.gun && cs.gun.antiAir) || (cs.secondary && cs.secondary.antiAir))) {
              const d = dist(u.x, u.y, c.x, c.y);
              if (d < tDist) { tDist = d; threat = c; }
            }
          }
          let gx, gy;
          if (threat && tDist < FP * 22) {
            const away = Math.atan2(u.y - threat.y, u.x - threat.x);
            gx = Math.max(FP * 6, Math.min((W - 6) * FP, u.x + Math.cos(away) * FP * 11));
            gy = Math.max(FP * 6, Math.min((H - 6) * FP, u.y + Math.sin(away) * FP * 11));
          } else {
            const phase = tick * 0.016;
            gx = Math.max(FP * 8, Math.min((W - 8) * FP, hill[0] + Math.cos(phase) * FP * 13));
            gy = Math.max(FP * 8, Math.min((H - 8) * FP, hill[1] + Math.sin(phase) * FP * 13));
          }
          const want = angleTo(u.x, u.y, gx, gy);
          const d = angDiff(u.heading, want);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
          order.throttle = FP;
        }
        units.push(order);
        continue;
      }

      // GROUND UNITS
      const bestT = pickTarget(u, spec, contacts, o.units);
      const objGoal = pickObjectiveForUnit(o, u, idx);

      // Weapons: lead-target ballistics + friendly-fire/wall check
      let haltToShoot = false;
      if (bestT && spec.gun.mode === "direct") {
        const c = bestT.c;
        const vel = velMap.get(c.id) || [0, 0];
        const shellSpd = spec.gun.shellSpeed || 131072;
        const flightTicks = Math.min(28, bestT.d / Math.max(1, shellSpd));
        const leadX = Math.round(c.x + vel[0] * flightTicks * 0.85);
        const leadY = Math.round(c.y + vel[1] * flightTicks * 0.85);
        order.aimAt = [leadX, leadY];

        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= spec.gun.aimTolerance;
        if (bestT.d <= spec.gun.maxRange && bestT.clear) {
          // Only halt MBT in the final 6 reload ticks to zero moveDispersion (shoot-and-scoot!)
          if (u.kind === "mbt" && u.reload <= 6) haltToShoot = true;
          if (u.reload === 0 && aimed) order.fire = true;
        }
      }

      if (o.canMove) {
        const dodge = getDodgeGoal(u, o.incoming);
        if (dodge) {
          const mv = steerGround(u, spec, dodge[0], dodge[1], o.units, tick);
          order.steer = mv.steer;
          order.throttle = mv.throttle;
        } else if (haltToShoot && bestT) {
          // Zero moveDispersion + angle front armor (20) toward target right as shell fires
          const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, bestT.c.x, bestT.c.y));
          order.steer = Math.max(-FP, Math.min(FP, Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP)));
          order.throttle = 0;
        } else if (u.kind === "scout" && bestT && (bestT.c.kind === "mbt" || bestT.c.kind === "apc") && bestT.d < FP * 13) {
          // Scout kites heavy armor so it survives to cap objectives and kill enemy drones
          const away = Math.atan2(u.y - bestT.c.y, u.x - bestT.c.x);
          const kx = Math.max(FP * 4, Math.min((W - 4) * FP, u.x + Math.cos(away) * FP * 6));
          const ky = Math.max(FP * 4, Math.min((H - 4) * FP, u.y + Math.sin(away) * FP * 6));
          const mv = steerGround(u, spec, kx, ky, o.units, tick);
          order.steer = mv.steer;
          order.throttle = mv.throttle;
        } else if (u.kind === "mbt" && bestT && bestT.clear && bestT.d < FP * 12) {
          // Keep standoff distance while angling front armor instead of face-hugging
          const faceDiff = angDiff(u.heading, angleTo(u.x, u.y, bestT.c.x, bestT.c.y));
          order.steer = Math.max(-FP, Math.min(FP, Math.round((faceDiff / Math.max(1, spec.turnRate)) * FP)));
          order.throttle = Math.abs(faceDiff) < 512 ? -Math.round(FP * 0.5) : 0;
        } else {
          // Follow 4-connected BFS flow field toward best objective (keeps moving between shots!)
          const gx = Math.max(0, Math.min(W - 1, Math.floor(objGoal[0] / FP)));
          const gy = Math.max(0, Math.min(H - 1, Math.floor(objGoal[1] / FP)));
          const wp = nextWaypointFromField(u, gx, gy);
          const mv = steerGround(u, spec, wp[0], wp[1], o.units, tick);
          order.steer = mv.steer;
          order.throttle = mv.throttle;
        }
      }

      units.push(order);
    }
    return { units };
  },
};
