// Local cover illustration. Keep the skyline reproducible across chart and theme changes.
export function paintSky(host) {
  let seed = 173;
  const rand = n => Math.floor((seed = seed * 16807 % 2147483647) / 2147483647 * n);
  const repeat = (n, f) => Array.from({length:n}, (_,i) => f(i)).join('');
  const stars = repeat(150, () => {
    const x = rand(1200), y = rand(108);
    return rand(14) ? `M${x} ${y}h1` : `M${x-2} ${y}h5m-2.5-3v6`;
  });

  function city(base, height, color, lights) {
    let blocks = '', windows = '', faces = '';
    for (let x = 0; x < 1200;) {
      const w = 4 + rand(17);
      const h = 6 + Math.floor(rand(height) * (.65 + .35 * Math.cos(x/44)) * Math.min(1,.24+Math.abs(x-671)/145));
      const y = base - h;
      blocks += `M${x} ${base}v-${h}h${w}v${h}z`;
      if (rand(3)) blocks += `M${x+1} ${y}v-3h${w/2}v3z`;
      if (h > 29) blocks += `M${x+3} ${y}v-10h1v10z`;
      faces += `M${x} ${base}v-${h}h${Math.floor(w/3)}v${h}z`;
      for (let j = 4; j < h; j+=4) {
        if (rand(3)) windows += `M${x+1} ${y+j}h${1+rand(w-2)}`;
      }
      x += w;
    }
    return `<path d="${blocks}" fill="${color}"/><path d="${faces}" fill="#e6d4ff" opacity=".13"/>
      <path d="${windows}" stroke="${lights}" stroke-dasharray="2 1 1 1" opacity=".72"/>`;
  }

  const towers = repeat(2, i => `<g transform="translate(${i?822:567} ${i?25:60}) scale(${i?1:.68})">
    <path d="M-4 121 -1 47h2l4 74M-2 47l2-47 2 47M-6 55H6v6H-6zM-3 43h6v5h-6z"/>
    <path stroke="#ffb09b" d="M0 13V1m-1 26h2m-2 4h2M-5 58H5M0 68v30"/>
    <circle cy="1" r="1.6" fill="#fff1bd"/></g>`);
  const water = repeat(200, () => `M${500+rand(350)} ${149+rand(47)}h${1+rand(16)}`);
  const train = repeat(6, i => `<g transform="translate(${350+i*55} 0)"><rect width="54" height="12" rx="2"/>
    <path stroke="#ffbd99" stroke-width="4" stroke-dasharray="1 2 5 1 5 2" d="M2 5h50"/></g>`);

  host.innerHTML = `<svg viewBox="0 0 1200 192" preserveAspectRatio="xMidYMid slice">
    <defs>
      <clipPath id="shore"><path d="M0 0h509v192H0zM835 0h365v192H835z"/></clipPath>
      <linearGradient id="twilight" x2="0" y2="1">
        <stop stop-color="light-dark(#7cbbdf,#161d4e)"/><stop offset=".36" stop-color="light-dark(#b8d8ed,#5056a3)"/>
        <stop offset=".58" stop-color="light-dark(#ffe0cd,#cb84ad)"/><stop offset=".74" stop-color="light-dark(#ffdbb9,#ffaa86)"/>
        <stop offset="1" stop-color="light-dark(#709bce,#36316c)"/>
      </linearGradient>
      <radialGradient id="afterglow"><stop stop-color="#ffe5b2"/><stop offset=".35" stop-color="#ffcb94" stop-opacity=".64"/><stop offset="1" stop-color="#ef8fa2" stop-opacity="0"/></radialGradient>
      <linearGradient id="trail"><stop stop-color="#e3ffff"/><stop offset="1" stop-color="#8deaff" stop-opacity="0"/></linearGradient>
      <linearGradient id="sun" x2="0" y2="1"><stop stop-color="#fffff6"/><stop offset="1" stop-color="#ffe1ab"/></linearGradient>
    </defs>
    <path fill="url(#twilight)" d="M0 0h1200v192H0z"/>
    <path d="${stars}" stroke="#f5fcff" opacity=".74"/>
    <ellipse cx="669" cy="109" rx="191" ry="152" fill="url(#afterglow)"/>
    <g stroke="white" fill="none"><circle cx="669" cy="96" r="74" opacity=".32"/><circle cx="669" cy="96" r="80" opacity=".45" stroke-dasharray="1 5"/></g>
    <circle cx="669" cy="96" r="51" fill="url(#sun)"/>
    <path fill="#ffbcad" opacity=".63" d="M519 82l99-4 32 4zM585 87l39-2 48 2zM671 104l73-6 45 6zM703 92l102-4 16 4zM562 114l57-4 62 3z"/>
    <path fill="#fbeaf4" opacity=".54" d="M680 67l70-5 34 2 15-4 99 7zM781 72l142-3 45 3zM372 54l111-2 12-2 64 4zM401 59l47-2 43 2z"/>
    <g fill="url(#trail)"><path d="M491 89L757 -22 496 89zM744 44l192-73-188 73zM413 41l154-58-150 58zM813 79l145-56-142 56z"/></g>
    <path fill="light-dark(#939bc4,#a36c9d)" d="M0 113L415 82 457 98 481 97 563 121 603 114 641 133 688 137 707 130 734 131 754 117 799 103 814 106 896 70 940 86 1200 50V146H0Z"/>
    <g fill="light-dark(#6b7aab,#574885)">
      ${city(146,35,'light-dark(#8d90ba,#795788)','#ffd1b1')}
      ${towers}
      ${city(148,59,'light-dark(#6477a0,#453d77)','#ffbf94')}
    </g>
    <path d="M0 149h1200" stroke="#ffdda5" stroke-width="2"/>
    <path d="${water}" stroke="#ffdac0" opacity=".45"/>
    <g fill="light-dark(#415887,#24264f)">
      <path d="M0 153h501l48 15 36 9 15 15H0zM1200 139H837l-42 12-49 17-17 24h471z"/>
      <g clip-path="url(#shore)">${city(192,105,'light-dark(#485d89,#1b2041)','#fbb88c')}</g>
    </g>
    <g transform="rotate(-3 660 172)" fill="light-dark(#263e67,#121932)">
      <path d="M0 173h1200v6H0zM538 179h8v30h-8zM643 179h7v30h-7zM748 179h7v30h-7z"/>
      <g transform="translate(0 162)">${train}</g>
      <path d="M678 163h4l8 8v2h-12z"/><path stroke="#ffe6be" d="M684 170h5M341 171h345M0 174h980"/>
    </g>
    <g stroke="light-dark(#334367,#131c39)" fill="none">
      <path d="M247 -17Q426 74 537 73Q733 143 903 41Q1023 43 1165 6M260 0Q426 83 537 80Q723 150 903 51Q1023 52 1165 16" stroke-width="1.2"/>
      <path d="M315 23Q440 97 547 97Q745 166 914 75Q1071 88 1200 37" stroke-width=".7"/>
      <path d="M538 192l-3-134m364 134 5-163" stroke-width="5"/>
      <path d="M518 74l34-2m-28 10 26-1m-29 16h29M883 41h39m-36 10h36m-32 24h27" stroke-width="3"/>
      <path d="M523 74v-7m25 6v-7m0 30v-8m341-47v-9m26 9v-9m-1 41v-9" stroke-width="2"/>
    </g>
  </svg>`;
}
