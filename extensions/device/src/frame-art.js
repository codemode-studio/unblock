// Run by osascript with a device type's folder. Draws the frame Xcode has for it, with a hole where
// the screen goes, and prints it with where that is, in points.
ObjC.import("AppKit");

const CHROMES = "/Library/Developer/DeviceKit/Chrome/";
const PIXELS_PER_POINT = 2;
/** Xcode has no picture of the Dynamic Island. These are the sizes iOS gives for its own. */
const islandOf = (model, radius) => ({
  width: model.startsWith("iPhone19,") ? 94.7 : 125.3,
  height: 36.7,
  y: model === "iPhone18,4" ? 20 : radius > 60 ? 14 : 11.3,
});

const plist = (path) => ObjC.deepUnwrap($.NSDictionary.dictionaryWithContentsOfFile(path)) ?? {};
const json = (path) =>
  JSON.parse(
    $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null).js,
  );

const load = (path) => $.NSImage.alloc.initWithContentsOfFile(path);
const sized = (image) => ({ width: image.size.width, height: image.size.height });

// oxlint-disable-next-line no-unused-vars -- osascript calls it.
function run([type]) {
  const own = `${type}/Contents/Resources/`;
  const profile = plist(`${own}profile.plist`);
  const { capabilities } = plist(`${own}capabilities.plist`);
  const display = capabilities.displays.find(({ screenID }) => screenID === 1);
  const screen = { width: display.width / display.scale, height: display.height / display.scale };
  const name = profile.chromeIdentifier.split(".").at(-1);
  const art = `${CHROMES}${name}.devicechrome/Contents/Resources/`;
  const { images, inputs = [] } = json(`${art}chrome.json`);
  const { sizing, devicePadding: pad } = images;

  const body = {
    x: pad.left,
    y: pad.top,
    width: screen.width + sizing.leftWidth + sizing.rightWidth,
    height: screen.height + sizing.topHeight + sizing.bottomHeight,
  };
  const hole = { x: body.x + sizing.leftWidth, y: body.y + sizing.topHeight, ...screen };
  const whole = {
    width: body.width + pad.left + pad.right,
    height: body.height + pad.top + pad.bottom,
  };

  const bitmap =
    $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
      null,
      Math.round(whole.width * PIXELS_PER_POINT),
      Math.round(whole.height * PIXELS_PER_POINT),
      8,
      4,
      true,
      false,
      $.NSDeviceRGBColorSpace,
      0,
      0,
    );
  bitmap.size = $.NSMakeSize(whole.width, whole.height);
  $.NSGraphicsContext.setCurrentContext(
    $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap),
  );
  const rect = ({ x, y, width, height }) =>
    $.NSMakeRect(x, whole.height - y - height, width, height);
  // Some of Apple's pictures go on past their edges.
  const draw = (image, at, how = $.NSCompositingOperationSourceOver) => {
    void $.NSGraphicsContext.saveGraphicsState;
    $.NSBezierPath.clipRect(rect(at));
    image.drawInRectFromRectOperationFraction(rect(at), $.NSZeroRect, how, 1);
    void $.NSGraphicsContext.restoreGraphicsState;
  };
  const piece = (each) => load(`${art}${each}.pdf`);

  const buttons = inputs.map(({ image, anchor, align, offsets, onTop }) => {
    const picture = piece(image);
    const { width, height } = sized(picture);
    const { x, y } = offsets.rollover;
    const along =
      align === "trailing" ? body.width - width : align === "center" ? (body.width - width) / 2 : 0;
    const at = {
      left: { x: x - width / 2, y },
      right: { x: body.width + x - width / 2, y },
      top: { x: along + x, y: y - height / 2 },
      bottom: { x: along + x, y: body.height + y },
    }[anchor];
    return { onTop, picture, at: { x: body.x + at.x, y: body.y + at.y, width, height } };
  });
  const press = (top) =>
    buttons.filter(({ onTop }) => onTop === top).forEach(({ picture, at }) => draw(picture, at));

  press(false);
  const corner = (each, right, bottom) => {
    const picture = piece(images[each]);
    const { width, height } = sized(picture);
    const x = right ? body.x + body.width - width : body.x;
    const y = bottom ? body.y + body.height - height : body.y;
    draw(picture, { x, y, width, height });
    return { width, height };
  };
  const tl = corner("topLeft", false, false);
  const tr = corner("topRight", true, false);
  const bl = corner("bottomLeft", false, true);
  const br = corner("bottomRight", true, true);
  const side = (each, x, y, width, height) => {
    const picture = piece(images[each]);
    const natural = sized(picture);
    const at = { x, y, width: width ?? natural.width, height: height ?? natural.height };
    if (each === "right") at.x -= natural.width;
    if (each === "bottom") at.y -= natural.height;
    draw(picture, at);
  };
  const across = body.width - tl.width - tr.width;
  const down = body.height - tl.height - bl.height;
  side("top", body.x + tl.width, body.y, across);
  side("bottom", body.x + bl.width, body.y + body.height, body.width - bl.width - br.width);
  side("left", body.x, body.y + tl.height, undefined, down);
  side("right", body.x + body.width, body.y + tr.height, undefined, down);

  const radius = display.cornerRadiusUL ?? 0;
  const fill = (at, round) => {
    void $.NSColor.blackColor.setFill;
    void $.NSBezierPath.bezierPathWithRoundedRectXRadiusYRadius(rect(at), round, round).fill;
  };
  // The mask is the screen's own shape, so what it leaves of this is the notch.
  fill(hole, radius);
  const { framebufferMask: mask, modelIdentifier: model } = profile;
  if (mask) draw(load(`${own}${mask}.pdf`), hole, $.NSCompositingOperationDestinationOut);
  else $.NSRectFillUsingOperation(rect(hole), $.NSCompositingOperationClear);
  if (capabilities.DeviceSupportsDynamicIsland) {
    const { width, height, y } = islandOf(model, radius);
    fill({ x: hole.x + (hole.width - width) / 2, y: hole.y + y, width, height }, height / 2);
  }
  press(true);

  const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $());
  return JSON.stringify({
    ...whole,
    screen: { ...hole, radius },
    png: png.base64EncodedStringWithOptions(0).js,
  });
}
