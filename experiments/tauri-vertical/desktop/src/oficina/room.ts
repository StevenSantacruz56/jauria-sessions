import { signal, stations, type Snapshot, type Status } from './model';

const ink = '#322a45', cream = '#fff3ce', wood = '#aa5f49', edge = '#773f43', light = '#ffbc74';
const glyphs: Record<string, number[]> = {
  A:[14,17,17,31,17,17,17], D:[30,17,17,17,17,17,30], U:[17,17,17,17,17,17,14],
  N:[17,25,25,21,19,19,17], S:[15,16,16,14,1,1,30], O:[14,17,17,17,17,17,14],
  P:[30,17,17,30,16,16,16], R:[30,17,17,30,20,18,17], T:[31,4,4,4,4,4,4], E:[31,16,16,30,16,16,31],
  '!':[4,4,4,4,4,0,4], '?':[14,17,1,2,4,0,4],
  '0':[14,17,19,21,25,17,14], '1':[4,12,4,4,4,4,14], '2':[14,17,1,2,4,8,31],
  '3':[30,1,1,14,1,1,30], '4':[2,6,10,18,31,2,2], '5':[31,16,16,30,1,1,30],
  '6':[14,16,16,30,17,17,14], '7':[31,1,2,4,8,8,8], '8':[14,17,17,14,17,17,14], '9':[14,17,17,15,1,1,14],
};

export function room(c: CanvasRenderingContext2D, snapshot: Snapshot) {
  function rect(x: number, y: number, w: number, h: number, color: string) {
    c.fillStyle = color;
    c.fillRect(x, y, w, h);
  }
  function box(x: number, y: number, w: number, h: number, color: string) {
    rect(x, y, w, h, ink);
    rect(x+2, y+2, w-4, h-4, color);
  }
  function label(text: string, cx: number, y: number, color = cream, unit = 2) {
    const start = cx - Math.floor((text.length * 6 - 1) * unit / 2);
    [...text].forEach((letter, i) => glyphs[letter].forEach((row, j) => {
      for (let k = 0; k < 5; k++) if (row & (16 >> k)) rect(start + (i*6+k)*unit, y+j*unit, unit, unit, color);
    }));
  }
  function clock(x: number, y: number, hour: number, minute: number, size: number) {
    for (let j = -size; j <= size; j++) {
      const r = Math.round(Math.sqrt(size*size-j*j));
      rect(x-r,y+j,r*2+1,1,ink);
      if (Math.abs(j) <= size-2) {
        const inner = Math.round(Math.sqrt((size-2)**2-j*j));
        rect(x-inner,y+j,inner*2+1,1,cream);
      }
    }
    if (size > 10) for (const offset of [-15,15]) {
      rect(x+offset-1,y-1,3,3,wood);
      rect(x-1,y+offset-1,3,3,wood);
    }
    function hand(turn: number, length: number) {
      for (let i=0; i<length; i++) rect(x+Math.round(Math.sin(turn*2*Math.PI)*i)-1,y-Math.round(Math.cos(turn*2*Math.PI)*i)-1,2,2,ink);
    }
    hand((hour+minute/60)/12,size*0.55);
    hand(minute/60,size*0.8);
  }
  function tray(x: number, s: Status) {
    const { ci, human, execution, done } = s.work;
    const total = ci + human + execution + done;
    for (let i = Math.min(total, 3)-1; i >= 0; i--) {
      box(x-18+i*3,100-i*3,34,34,cream);
      rect(x-12+i*3,106-i*3,18,2,wood);
    }
    if (ci) clock(x-2,120,3,0,10);
    if (human) {
      const at = ci ? x+12 : x-2;
      rect(at-7,116,14,10,ink);
      for (let i=0; i<4; i++) rect(at-7+4*i,109+Math.abs(1-i)*2,2,10,ink);
      rect(at-11,117,5,5,ink);
      rect(at-5,126,10,3,ink);
    }
    if (s.event === 'finding') label('!',x+12,110,'#ab303e');
    box(x-25,131,50,15,'#577194');
    rect(x-23,133,46,2,'#93cfde');
    label(String(Math.min(999,total)),x,136,cream,1);
  }

  const night = stations.every(p => snapshot.bots[p.bot].availability === 'off');
  rect(0,0,480,270,night ? '#7d7395' : '#f4c895');
  for (let i=0;i<480;i+=24) rect(i,0,2,143,night ? '#746b8e' : '#eebc8b');
  rect(0,0,480,10,edge);
  rect(0,6,480,3,wood);
  rect(0,139,480,49,'#53617a');
  for (let i=0;i<480;i+=16) rect(i,139,2,48,'#424760');
  rect(0,138,480,4,ink);
  rect(0,142,480,3,'#8893a0');
  rect(0,184,480,86,edge);
  for (let i=0;i<5;i++) {
    const y = 190+18*i;
    rect(0,y,480,16,i%2 ? '#ca8061' : '#da9268');
    rect(0,y,480,2,'#eda36d');
    for (let x=(i%2)*42;x<480;x+=96) {
      rect(x,y,2,16,edge);
      rect(x+12,y+8,22,2,wood);
      rect(x+54,y+5,14,2,light);
    }
  }
  const [hour, minute] = signal(snapshot.bots.aduana).split(':').map(Number);
  clock(240,43,hour,minute,20);
  // Central post box, raised flag and envelope.
  box(235,145,10,50,wood);
  box(219,116,42,42,'#ba4052');
  rect(221,118,38,5,'#ff8867');
  rect(225,126,30,5,ink);
  rect(230,136,20,13,cream);
  for (let i=0;i<5;i++) {
    rect(230+i*2,136+i*2,2,2,wood);
    rect(248-i*2,136+i*2,2,2,wood);
  }
  rect(259,103,3,31,ink);
  rect(262,103,11,8,'#ba4052');

  for (const station of stations) {
    const { bed, direction, desk, bot } = station;
    const x = bed + 100*direction;
    const s = snapshot.bots[bot];
    const accent = direction === 1 ? '#45989b' : '#cb5f59';
    // Recessed window with layered hills and a plant on the sill.
    box(bed-34,34,68,80,cream);
    rect(bed-29,39,58,70,night ? '#454273' : '#7acadd');
    rect(bed+8,48,12,12,cream);
    for (let i=0;i<29;i++) {
      const h = 33-Math.abs(i-9)*2;
      rect(bed-29+i*2,109-h,2,h,night ? '#585480' : '#669aab');
      const front = 22-Math.abs(i-22);
      rect(bed-29+i*2,109-front,2,front,night ? '#383c61' : '#427385');
    }
    rect(bed-2,38,4,72,cream);
    rect(bed-30,68,60,4,cream);
    box(bed-39,112,78,8,wood);
    rect(bed-19,83,6,24,'#235352');
    rect(bed-27,91,10,8,'#357761');
    rect(bed-14,88,9,9,'#56a766');
    box(bed-26,99,20,14,'#e27d55');
    box(x-51,27,102,30,ink);
    rect(x-49,29,98,3,accent);
    label(desk.toUpperCase(),x,36);
    box(x-53,146,106,44,wood);
    box(x-58,144,116,10,light);
    rect(x-49,154,98,5,edge);
    for (const side of [-1,1]) {
      box(x+side*25-21,162,42,21,'#c67950');
      rect(x+side*25-6,167,12,3,ink);
    }
    const monitor = x-direction*26;
    box(monitor-23,88,46,38,'#31435a');
    rect(monitor-3,126,6,15,ink);
    rect(monitor-14,140,28,4,ink);
    for (let i=0;i<4;i++) rect(monitor-16,96+i*6,[19,30,23,12][i],2,i%2 ? '#9bdde2' : '#ffe6a5');
    if (s.activity === 'checking') rect(monitor+12,117,5,5,'#86ff94');
    tray(x+direction*27,s);
    // Cushion and turned-up ends.
    box(bed-39,208,78,22,accent);
    rect(bed-33,210,66,8,cream);
    rect(bed-34,223,68,3,edge);
    for (const dx of [-39,29]) box(bed+dx,202,10,19,accent);
    if (s.health !== 'ok' || s.availability === 'paused') {
      box(x-15,61,30,24,s.health === 'error' ? '#a32a40' : ink);
      if (s.health !== 'ok') label(s.health === 'stale' ? '?' : '!',x,66);
      else for (const dx of [-6,2]) rect(x+dx,67,4,12,cream);
    }
  }
}
