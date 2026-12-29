const ui = require("./ui");

const colors = {
  orange: "#ff9729",
  yellow: "#ffda59",
  cyan: "#63ddec",
  green: "#76e7ab",
  red: "#ff6665",
  pink: "#ff8bc8",
  blue: "#679fff",
  purple: "#b198ff",
  gray: "#a4afba",
};

const characters = {
  rover:
    '<path d="M48 22V9h4v13M6 42h88v26H6z"/><circle cx="50" cy="9" r="6"/><rect x="12" y="21" width="76" height="66" rx="19"/><rect x="19" y="33" width="62" height="42" rx="13" fill="#101620"/>',
  wisp: '<path d="M14 78Q19 59 19 43A33 33 0 0 1 85 43Q85 62 89 78C90 92 80 93 70 84Q62 76 54 86Q46 96 38 86Q30 76 22 86Q10 94 14 78Z"/>',
  nova: '<path d="M40 14Q50 -1 60 14L70 29L88 34Q104 39 91 53L78 67L79 85Q78 99 64 91L50 83L36 91Q22 99 21 85L22 67L9 53Q-4 39 12 34L30 29Z"/>',
  sprout:
    '<path d="M48 35Q19 29 21 8Q43 6 50 24Q56 4 82 4Q82 25 53 32V41H48Z"/><ellipse cx="50" cy="62" rx="38" ry="33"/>',
  bun: '<g transform="rotate(-14 32 32)"><ellipse cx="32" cy="32" rx="12" ry="29"/><ellipse cx="32" cy="28" rx="5" ry="16" fill="#121630" opacity=".32"/></g><g transform="rotate(14 68 32)"><ellipse cx="68" cy="32" rx="12" ry="29"/><ellipse cx="68" cy="28" rx="5" ry="16" fill="#121630" opacity=".32"/></g><rect x="11" y="29" width="78" height="65" rx="31"/>',
};

function svg(content, size) {
  const source =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100">' +
    content +
    "</svg>";
  return ui.image({ src: "data:image/svg+xml," + encodeURIComponent(source), size });
}

function body(face, ink, size) {
  const matte = face.style === "soft-matte";
  const pattern =
    '<pattern id="dots" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M0 0h3v3H0zM3 3h3v3H3z" fill="#101620"/></pattern>';
  const gradient =
    '<radialGradient id="shade" cx=".32" cy=".22" r=".83"><stop stop-color="white" stop-opacity=".32"/><stop offset=".42" stop-color="white" stop-opacity="0"/><stop offset=".93" stop-color="#111531" stop-opacity=".48"/><stop offset="1" stop-color="#111531" stop-opacity=".22"/></radialGradient>';
  const shape = characters[face.character];
  const texture = matte
    ? '<g fill="url(#shade)">' + shape + "</g>"
    : '<clipPath id="edge"><path d="M0 58H35V52H52V46H64V37H70V22H76V4H100V100H0Z"/></clipPath><g clip-path="url(#edge)" fill="url(#dots)">' +
      shape +
      "</g>";
  return svg(
    (matte ? gradient : pattern) + '<g fill="' + ink + '">' + shape + "</g>" + texture,
    size,
  );
}

const movements = {
  idle: { period: 5.2, duration: 0.16, scaleY: 0.12 },
  working: { period: 1.5, x: 0.075 },
  needsYou: { period: 4, duration: 0.55, y: -0.045 },
  scheduled: { period: 3.5, y: 0.025 },
  watching: { period: 5, x: 0.1 },
};

function portrait(avatar, size, state) {
  const { face, color } = avatar;
  const ink = colors[color] ?? colors.blue;
  const { character, style } = face;
  const center =
    character === "bun" || character === "sprout" ? 61 : character === "rover" ? 54 : 50;
  const h = state === "scheduled" ? 4 : state === "needsYou" ? 21 : state === "working" ? 13 : 16;
  const y = center - h / 2 - (state === "needsYou" ? 4 : 0);
  const eye = (x) =>
    '<rect x="' +
    x +
    '" y="' +
    y +
    '" width="9" height="' +
    h +
    '" rx="' +
    (style === "dither" ? 1 : 4.5) +
    '"/>';
  const eyes = svg(
    '<g fill="' + (character === "rover" ? ink : "#101620") + '">' + eye(35) + eye(56) + "</g>",
    size,
  );
  const move = movements[state];
  return ui.box({ w: size, h: size, shrink: false }, [
    body(face, ink, size),
    ui.box({ pin: { left: 0, top: 0 }, w: size, h: size }, [
      move
        ? ui.oscillate(
            {
              ...move,
              x: (move.x ?? 0) * size,
              y: (move.y ?? 0) * size,
              steps: style === "dither" ? 6 : 0,
            },
            [eyes],
          )
        : eyes,
    ]),
  ]);
}

function swatch(color) {
  return svg('<circle cx="50" cy="50" r="49" fill="' + colors[color] + '"/>', 15);
}

module.exports = {
  portrait,
  swatch,
  characters: Object.keys(characters),
  colors: Object.keys(colors),
};
