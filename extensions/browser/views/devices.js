/** The sizes a page can be given, as `devices.ts` has them, upright. */
module.exports = [
  {
    title: "Phones",
    kind: "phone",
    devices: [
      { id: "iphone-se", name: "iPhone SE", width: 375, height: 667 },
      { id: "iphone-16-pro", name: "iPhone 16 Pro", width: 402, height: 874 },
      { id: "pixel-7", name: "Pixel 7", width: 412, height: 915 },
    ],
  },
  {
    title: "Tablets",
    kind: "tablet",
    devices: [
      { id: "ipad-mini", name: "iPad mini", width: 768, height: 1024 },
      { id: "ipad-air", name: "iPad Air", width: 820, height: 1180 },
    ],
  },
  {
    title: "Computers",
    kind: "desktop",
    devices: [
      { id: "laptop", name: "Laptop", width: 1280, height: 800 },
      { id: "desktop", name: "Desktop", width: 1440, height: 900 },
      { id: "large-desktop", name: "Large desktop", width: 1920, height: 1080 },
    ],
  },
];
