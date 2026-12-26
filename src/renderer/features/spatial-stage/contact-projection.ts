import {validPage, type PagePoint as Point} from "@shared/spatial-calibration";

// Solve the eight coefficients in normalized coordinates. A horizon crossing the
// captured image would flip part of the hand behind the viewer, so reject it.
export function pageTransform(from: Point[], to: Point[]) {
  if (!validPage(from) || !validPage(to)) return null;
  const rows = from.flatMap(([x,y], i) => {
    const [u,v] = to[i]!;
    return [[x,y,1,0,0,0,-u*x,-u*y,u], [0,0,0,x,y,1,-v*x,-v*y,v]];
  });
  for (let j = 0; j < 8; j++) {
    let pivot = j;
    for (let r = j + 1; r < 8; r++) {
      if (Math.abs(rows[r]![j]!) > Math.abs(rows[pivot]![j]!)) pivot = r;
    }
    const divisor = rows[pivot]![j]!;
    if (Math.abs(divisor) < 1e-8) return null;
    [rows[j], rows[pivot]] = [rows[pivot]!, rows[j]!];
    const unit = rows[j]!.map(n => n / divisor);
    rows[j] = unit;
    rows.forEach((row, r) => {
      if (r !== j) rows[r] = row.map((n, k) => n - row[j]! * unit[k]!);
    });
  }
  const [a,b,c,d,e,f,g,i] = rows.map(row => row[8]!) as [number,number,number,number,number,number,number,number];
  if (Math.min(1+g, 1+i, 1+g+i) < 0.02) return null;
  return {
    css(w: number,h: number) {
      if (!w || !h) return null;
      const matrix = [a,d*h/w,0,g/w, b*w/h,e,0,i/h, 0,0,1,0, c*w,f*h,0,1];
      return matrix.every(Number.isFinite) ? "matrix3d(" + matrix.join(",") + ")" : null;
    },
    project([x,y]:Point):Point {
      const scale = 1+g*x+i*y;
      return scale>0.02 ? [(a*x+b*y+c)/scale,(d*x+e*y+f)/scale] : [NaN,NaN];
    },
  };
}

export type ContactGuide = {
  page: Point[];
  grip: Point;
  destination: Point;
  paper: Point[];
  retaining: Point[];
  distanceCm: number;
  joined: boolean;
};

export function inPicture([x,y]: Point) {
  return x >= 0 && y >= 0 && x <= 1 && y <= 1;
}

/** Transform only on the marked book plane, including the paper travel.
 * Above-plane fingers are not reconstructed from this projection. */
export function guidedMotion(guide: ContactGuide, stage: Point[], real: Point[]) {
  const warp = pageTransform(stage, real);
  if (!warp || !guide.joined || guide.distanceCm <= 0) return null;
  const grip = warp.project(guide.grip);
  const destination = warp.project(guide.destination);
  const paper = guide.paper.map(warp.project);
  const retaining = guide.retaining.map(warp.project);
  if (![grip,destination,...paper,...retaining].every(p => p.every(Number.isFinite))) return null;
  return { grip,destination,paper,retaining };
}

function distance([x,y]: Point, [u,v]: Point, aspect: number) {
  return Math.hypot((x-u)*aspect,y-v);
}

export function motionReport(
  model: NonNullable<ReturnType<typeof guidedMotion>>, aspect: number, start: Point[], end: Point[],
) {
  const [a,p,b,c] = start;
  const [d,q,e,f] = end;
  if (!a || !d || !inPicture(model.grip) || !inPicture(model.destination)) return null;
  const travel = (u: Point,v: Point):Point => [v[0]-u[0],v[1]-u[1]];
  const intended = travel(model.grip,model.destination);
  const actual = travel(a,d);
  const span = distance(model.grip,model.destination,aspect);
  if (span < .01) return null;
  const ratio = (intended[0]*actual[0]*aspect*aspect+intended[1]*actual[1]) / (span*span);
  const offAxis = Math.abs(intended[0]*actual[1]-intended[1]*actual[0])*aspect/span;
  const paper = p && q ? travel(p,q) : null;
  const paperRatio=paper ? (intended[0]*paper[0]*aspect*aspect+intended[1]*paper[1])/(span*span) : 0;
  const distinct=!!(p && q && distance(a,p,aspect)>.005 && distance(d,q,aspect)>.005);
  const slip = paper ? distance(paper,actual,aspect) : null;
  const edge = b && c && e && f ? Math.max(distance(b,e,aspect),distance(c,f,aspect)) : null;
  return {ratio,paperRatio,distinct,offAxis,slip,edge,startDrift:distance(a,model.grip,aspect),
    endDrift:distance(d,model.destination,aspect)};
}

/** Count area of the marked paper using a uniform grid on its *own* plane.
 * The user marks the full projected rectangle, the visible page edge and the
 * finger region. No segmentation, and no inference from the edge of the image. */
export function markedVisibility(paper:Point[], hand:Point[], grip:Point, a:Point,b:Point) {
  if (!validPage(hand) || !validPage(paper) || !inPicture(grip) ||
    [a,b].some(([x,y])=>x<=.01 || x>=.99 || y<=.01 || y>=.99) ||
    Math.hypot(b[0]-a[0],b[1]-a[1]) < .025) return null;
  const warp = pageTransform([[0,0],[1,0],[1,1],[0,1]],paper);
  if (!warp) return null;
  function sideOf([x,y]:Point,[u,v]:Point,[s,t]:Point) {
    return (u-x)*(t-y)-(v-y)*(s-x);
  }
  const sign = sideOf(a,b,grip);
  if (Math.abs(sign)<.002) return null;
  const inside = (quad:Point[],point:Point)=>quad.every((p,i)=>sideOf(p,quad[(i+1)%4]!,point)>=-1e-7);
  if (!inside(paper,grip) || !inside(hand,grip)) return null;
  let visible=0, finger=0, hidden=0, clipped=0;
  for (let j=0;j<32;j++) for(let i=0;i<64;i++) {
    const point = warp.project([(i+.5)/64,(j+.5)/32]);
    if (!inPicture(point)) clipped++;
    else if (sideOf(a,b,point)*sign<0) hidden++;
    else if (inside(hand,point)) finger++;
    else visible++;
  }
  return {visible,finger,hidden,clipped,total:2048};
}
