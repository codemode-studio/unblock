/** Rules tried on macOS before the sandbox gets them. The numbers are the system calls of System V IPC. */
export const TIGHTER = `
(deny syscall-unix
  (syscall-number 251 252 253 254 255 256 258 259 260 261 262 263 264 265))
(deny file-write-xattr (literal (param "DATA")))
`;
