import type { Picture } from './catalog';

// Small, decorative illustrations shared by the welcome card, library and spotlights.
const drawings: Record<Picture, string> = {
  details:
    '<path d="M36 19h41l14 14v48H36z" fill="white"/><path d="M76 19v15h15M47 35h17m-17 10h33M47 53h27m-27 15h12"/><path d="m68 73 2-10 25-25 8 8-25 25z" fill="#ff973f"/><path d="m91 42 8 8"/>',
  audio:
    '<rect x="22" y="26" width="84" height="52" rx="12" fill="white"/><path d="M34 48v7m6-15v22m6-16v10m6-21v32m6-26v20m6-15v10m6-19v28m6-21v14m6-10v6m6-11v16m6-11v6" stroke="#e8620a" stroke-width="3.6"/><circle cx="97" cy="70" r="15" fill="#ffc283"/><path d="m94 64 9 6-9 6z" fill="#193965"/>',
  lists:
    '<rect x="40" y="17" width="56" height="57" rx="6" fill="#ffc283" transform="rotate(9 68 46)"/><rect x="29" y="26" width="58" height="57" rx="6" fill="white"/><path d="m39 41 3 3 6-7m-9 17 3 3 6-7m-9 17 3 3 6-7" stroke="#ee710d"/><path d="M55 41h21M55 54h16M55 67h21"/>',
  received:
    '<circle cx="61" cy="50" r="31" fill="white"/><path d="M61 29v21l14 6m-38-6h2m22 22v2m21-24h2"/><circle cx="87" cy="69" r="16" fill="#ffc283"/><path d="m79 69 5 5 10-11" stroke-width="3.8"/>',
  automatic:
    '<rect x="24" y="32" width="80" height="39" rx="19.5" fill="#ff963d"/><path d="M36 49v6m7-13v20m7-16v11m7-15v18" stroke="#fff" stroke-width="3.5"/><circle cx="84" cy="51.5" r="15" fill="white"/><path d="m77 52 5 5 9-11"/>',
  sermons:
    '<path d="M22 32q0-6 6-6h22l9 9h35q6 0 6 6v32H22z" fill="#ffc283"/><path d="M21 46h80l-6 33H27z" fill="white"/><circle cx="74" cy="55" r="17" fill="#fff3df"/><path d="m87 68 15 15" stroke-width="6"/><path d="M67 54v3m7-10v16m7-12v8" stroke="#ed700d"/>',
  publish:
    '<path d="M20 47 106 19 80 82 60 60 46 73l1-18z" fill="white"/><path d="m47 55 59-36-46 41-14 13z" fill="#ff973f"/><path d="m16 68 14-6m-6 17 12-5" stroke="#ef720d"/>',
  access:
    '<rect x="30" y="36" width="68" height="47" rx="9" fill="white"/><path d="M46 36v-4a18 18 0 0 1 36 0" stroke-width="6"/><circle cx="64" cy="55" r="7" fill="#ff963d"/><path d="M64 62v8" stroke-width="5"/>',
  people:
    '<circle cx="83" cy="39" r="12" fill="white"/><path d="M61 73a22 19 0 1 1 44 0z" fill="#ffc283"/><circle cx="50" cy="34" r="15" fill="white"/><path d="M21 78a29 25 0 1 1 58 0z" fill="white"/><path d="M37 56q13 25 26 0" fill="#ff963d"/>',
  phone:
    '<rect x="41" y="12" width="46" height="76" rx="9" fill="white"/><path d="M58 19h12"/><rect x="49" y="28" width="12" height="12" rx="3" fill="#ffc283"/><rect x="67" y="28" width="12" height="12" rx="3" fill="#ffc283"/><rect x="49" y="47" width="30" height="30" rx="7" fill="#ff973f"/><path d="M64 54v16m-8-8h16" stroke="#fff" stroke-width="4"/>',
};

export function artFor(picture: Picture) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 100">
    <circle cx="64" cy="50" r="47" fill="#ffe4c4"/>
    <g fill="none" stroke="#193965" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.7">
      ${drawings[picture]}
      <path d="M24 14v10m-5-5h10m77 63v8m-4-4h8" stroke="#e65d06"/>
      <circle cx="109" cy="32" r="2.3" fill="#193965" stroke="none"/>
    </g></svg>`;
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}
