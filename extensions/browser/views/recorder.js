// The looks of a press and the keys follow T3 Code's recordings (pingdotgg/t3code, MIT).
const TYPES = [
  "video/mp4;codecs=avc1.640034",
  "video/mp4;codecs=avc1.42E01E",
  "video/webm;codecs=vp9",
  "video/webm",
];
const BITS_PER_PIXEL = 0.1;
const MOST_BITS = 20_000_000;
const ARROW = new Path2D("M1 1v18l4-4 4 8 3-1.5-4-8h7Z");

/**
 * Runs in an empty page of its own and makes a video of the pictures it is given. `frame` takes one
 * as base64, or null for the last one again, and what `presses.js` said of the page then.
 */
module.exports = ({ rate, pointer, keys, color }) => {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { alpha: false });
  let picture = null;
  let track, recorder;
  let parts = [];
  let drawn = Promise.resolve();
  let kept = Promise.resolve();

  function drawPresses(shown, left, top, scale) {
    context.save();
    context.translate(left, top);
    context.scale(scale, scale);
    if (pointer && shown.press) {
      const gone = 1 - shown.press.left;
      context.strokeStyle = context.fillStyle = color;
      context.lineWidth = 2;
      context.beginPath();
      context.arc(shown.press.x, shown.press.y, 20 * (1 + gone / 2), 0, Math.PI * 2);
      context.globalAlpha = 0.14 * (1 - gone);
      context.fill();
      context.globalAlpha = 0.9 * (1 - gone);
      context.stroke();
      context.globalAlpha = 1;
    }
    if (shown.pointer) {
      context.save();
      context.translate(shown.pointer.x - 1, shown.pointer.y - 1);
      context.fillStyle = "black";
      context.strokeStyle = "white";
      context.lineWidth = 1.5;
      context.lineJoin = "round";
      // oxlint-disable-next-line unicorn/no-array-fill-with-reference-type -- A canvas is no array.
      context.fill(ARROW);
      context.stroke(ARROW);
      context.restore();
    }
    if (keys && shown.keys) {
      const width = shown.width;
      const height = (canvas.height - 2 * top) / scale;
      context.font = "500 20px system-ui, sans-serif";
      const across = Math.min(width - 32, context.measureText(shown.keys).width + 28);
      context.fillStyle = "rgba(32, 32, 34, .86)";
      context.beginPath();
      context.roundRect((width - across) / 2, height - 64, across, 40, 10);
      context.fill();
      context.fillStyle = "white";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(shown.keys, width / 2, height - 44, across - 16);
    }
    context.restore();
  }

  function start() {
    // H.264 takes even sides only.
    canvas.width = picture.width & ~1;
    canvas.height = picture.height & ~1;
    const stream = canvas.captureStream(0);
    [track] = stream.getVideoTracks();
    const bits = canvas.width * canvas.height * rate * BITS_PER_PIXEL;
    recorder = new MediaRecorder(stream, {
      mimeType: TYPES.find((type) => MediaRecorder.isTypeSupported(type)),
      videoBitsPerSecond: Math.min(MOST_BITS, Math.round(bits)),
    });
    recorder.ondataavailable = ({ data }) => {
      if (!data.size) return;
      kept = kept.then(async () => {
        parts.push(new Uint8Array(await data.arrayBuffer()).toBase64());
      });
    };
    recorder.start(1000);
  }

  function draw(shown) {
    if (!recorder) start();
    const fit = Math.min(canvas.width / picture.width, canvas.height / picture.height);
    const [width, height] = [picture.width * fit, picture.height * fit];
    const [left, top] = [(canvas.width - width) / 2, (canvas.height - height) / 2];
    context.fillStyle = "black";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(picture, left, top, width, height);
    if (shown) drawPresses(shown, left, top, width / shown.width);
    track.requestFrame();
  }

  const take = () => ({ type: recorder?.mimeType ?? null, parts: parts.splice(0) });

  return {
    frame(data, shown) {
      drawn = drawn.then(async () => {
        if (data) {
          const blob = new Blob([Uint8Array.fromBase64(data)], { type: "image/jpeg" });
          const next = await createImageBitmap(blob);
          picture?.close();
          picture = next;
        }
        if (picture) draw(shown);
      });
    },
    /** What was recorded since the last time. */
    take,
    async stop() {
      await drawn;
      if (recorder) {
        draw(null);
        await new Promise((done) => {
          recorder.onstop = done;
          recorder.stop();
        });
        await kept;
      }
      return take();
    },
  };
};
