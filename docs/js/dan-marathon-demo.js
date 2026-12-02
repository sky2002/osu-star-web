// Four short original practice charts. Each beatmap is built locally.
export function demoFiles() {
  const names = ['四轨轮指', '双押接叠', '交替长条', '末段加速'];
  return names.map((name, kind) => {
    const objects = [];
    let t = 0;
    const note = (lane, hold = 0) => {
      const head = [64 + lane * 128, 192, t, hold ? 128 : 1, 0];
      head.push(hold ? (t + hold) + ':0:0:0:0:' : '0:0:0:0:');
      objects.push(head.join(','));
    };
    for (let i = 0; i < 192; i++) {
      if (kind === 0) note([0, 1, 3, 2, 1, 0, 2, 3][i % 8]);
      if (kind === 1) { note(i % 2); note(2 + Math.floor(i / 4) % 2); }
      if (kind === 2) { note(i % 4, i % 2 ? 145 : 350); }
      if (kind === 3) { note(i % 4); if (i >= 120 && i % 2 === 0) note((i + 2) % 4); }
      t += kind === 3 && i >= 120 ? 90 : 150;
    }
    const data = ['osu file format v14', '[General]', 'Mode:3', '[Metadata]', 'Title:' + name,
      'Artist:练习谱', 'Creator:4K', 'Version:演示', '[Difficulty]', 'CircleSize:4', 'OverallDifficulty:8',
      '[TimingPoints]', '0,600,4,2,1,70,1,0', '[HitObjects]', ...objects];
    return new File([data.join('\n')], name + '.osu');
  });
}
