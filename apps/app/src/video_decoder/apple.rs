//! Apple's VideoToolbox, which every Mac has.

use super::{Damaged, Decoder, Picture, Pixels, units};
use std::{
    ffi::c_void,
    path::Path,
    ptr,
    sync::{Mutex, PoisonError},
};

type Ref = *const c_void;
type Status = i32;

#[repr(C)]
struct OnPicture {
    call: extern "C" fn(*mut c_void, *mut c_void, Status, u32, *mut c_void, Time, Time),
    context: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Time {
    value: i64,
    scale: i32,
    flags: u32,
    epoch: i64,
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    static kCFTypeDictionaryKeyCallBacks: c_void;
    static kCFTypeDictionaryValueCallBacks: c_void;
    static kCFAllocatorNull: Ref;
    fn CFDictionaryCreate(
        allocator: Ref,
        keys: *const Ref,
        values: *const Ref,
        count: isize,
        on_key: *const c_void,
        on_value: *const c_void,
    ) -> Ref;
    fn CFNumberCreate(allocator: Ref, kind: isize, value: *const c_void) -> Ref;
    fn CFRetain(of: Ref) -> Ref;
    fn CFRelease(of: Ref);
}

#[link(name = "CoreVideo", kind = "framework")]
unsafe extern "C" {
    static kCVPixelBufferPixelFormatTypeKey: Ref;
    static kCVPixelBufferIOSurfacePropertiesKey: Ref;
    fn CVPixelBufferGetWidth(buffer: Ref) -> usize;
    fn CVPixelBufferGetHeight(buffer: Ref) -> usize;
}

#[link(name = "CoreMedia", kind = "framework")]
unsafe extern "C" {
    fn CMVideoFormatDescriptionCreateFromH264ParameterSets(
        allocator: Ref,
        count: usize,
        sets: *const *const u8,
        sizes: *const usize,
        length_bytes: i32,
        out: *mut Ref,
    ) -> Status;
    fn CMBlockBufferCreateWithMemoryBlock(
        allocator: Ref,
        memory: *const c_void,
        length: usize,
        memory_allocator: Ref,
        source: *const c_void,
        offset: usize,
        data_length: usize,
        flags: u32,
        out: *mut Ref,
    ) -> Status;
    fn CMSampleBufferCreateReady(
        allocator: Ref,
        block: Ref,
        format: Ref,
        samples: isize,
        timings: isize,
        timing: *const c_void,
        sizes: isize,
        size: *const usize,
        out: *mut Ref,
    ) -> Status;
}

#[link(name = "VideoToolbox", kind = "framework")]
unsafe extern "C" {
    fn VTDecompressionSessionCreate(
        allocator: Ref,
        format: Ref,
        decoder: Ref,
        pictures: Ref,
        on_picture: *const OnPicture,
        out: *mut Ref,
    ) -> Status;
    fn VTDecompressionSessionDecodeFrame(
        session: Ref,
        sample: Ref,
        flags: u32,
        context: *mut c_void,
        info: *mut u32,
    ) -> Status;
    fn VTDecompressionSessionInvalidate(session: Ref);
}

/// A CoreFoundation object this owns one retain of.
struct Owned(Ref);

impl Owned {
    fn made(make: impl FnOnce(*mut Ref) -> Status) -> Result<Self, Damaged> {
        let mut made = ptr::null();
        match (make(&raw mut made), made.is_null()) {
            (0, false) => Ok(Self(made)),
            _ => Err(Damaged),
        }
    }
}

impl Owned {
    fn new(made: Ref) -> Result<Self, Damaged> {
        (!made.is_null()).then_some(Self(made)).ok_or(Damaged)
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: made by a `Create` call or a retain, and released once.
        unsafe { CFRelease(self.0) }
    }
}

/// A decoded `CVPixelBuffer`, which VideoToolbox no longer writes to.
pub struct Buffer(Owned);

impl Buffer {
    /// Valid for as long as `self` is.
    pub fn as_ptr(&self) -> *mut c_void {
        self.0.0.cast_mut()
    }
}

struct Session(Owned);

impl Drop for Session {
    fn drop(&mut self) {
        // SAFETY: a live session, whose decoding is synchronous, so none is under way.
        unsafe { VTDecompressionSessionInvalidate(self.0.0) }
    }
}

/// Where the session leaves its latest picture.
type Out = Mutex<Option<Result<Buffer, Damaged>>>;

struct Stream {
    sets: [Vec<u8>; 2],
    session: Session,
    format: Owned,
    /// Declared after the session, which may still write to it while it ends.
    out: Box<Out>,
}

#[derive(Default)]
struct Apple(Option<Stream>);

#[allow(clippy::unnecessary_wraps)]
pub fn open(_: &Path) -> Result<Box<dyn Decoder>, String> {
    Ok(Box::<Apple>::default())
}

extern "C" fn on_picture(
    out: *mut c_void,
    _: *mut c_void,
    status: Status,
    _: u32,
    image: *mut c_void,
    _: Time,
    _: Time,
) {
    let picture = if status == 0 && !image.is_null() {
        // SAFETY: a live buffer, which the retain keeps.
        Ok(Buffer(Owned(unsafe { CFRetain(image) })))
    } else {
        Err(Damaged)
    };
    // SAFETY: the `Out` of the stream this session belongs to, which outlives the session.
    let out = unsafe { &*out.cast_const().cast::<Out>() };
    *out.lock().unwrap_or_else(PoisonError::into_inner) = Some(picture);
}

fn begin(sets: [Vec<u8>; 2]) -> Result<Stream, Damaged> {
    let nv12 = i32::from_be_bytes(*b"420v");
    const SINT32: isize = 3;
    let pointers = [sets[0].as_ptr(), sets[1].as_ptr()];
    let sizes = [sets[0].len(), sets[1].len()];
    // SAFETY: every pointer is to a live local or a system constant, and each `Create` result is
    // owned once. The callback takes the layout `OnPicture` declares.
    unsafe {
        let format = Owned::made(|out| {
            CMVideoFormatDescriptionCreateFromH264ParameterSets(
                ptr::null(),
                2,
                pointers.as_ptr(),
                sizes.as_ptr(),
                4,
                out,
            )
        })?;
        let dictionary = |keys: &[Ref], values: &[Ref]| {
            Owned::new(CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                keys.len() as isize,
                &raw const kCFTypeDictionaryKeyCallBacks,
                &raw const kCFTypeDictionaryValueCallBacks,
            ))
        };
        let nv12 = Owned::new(CFNumberCreate(
            ptr::null(),
            SINT32,
            (&raw const nv12).cast(),
        ))?;
        let shared = dictionary(&[], &[])?;
        let pictures = dictionary(
            &[
                kCVPixelBufferPixelFormatTypeKey,
                kCVPixelBufferIOSurfacePropertiesKey,
            ],
            &[nv12.0, shared.0],
        )?;
        let out = Box::new(Out::default());
        let callback = OnPicture {
            call: on_picture,
            context: (&raw const *out).cast_mut().cast(),
        };
        let session = Session(Owned::made(|out| {
            VTDecompressionSessionCreate(
                ptr::null(),
                format.0,
                ptr::null(),
                pictures.0,
                &raw const callback,
                out,
            )
        })?);
        Ok(Stream {
            sets,
            session,
            format,
            out,
        })
    }
}

impl Decoder for Apple {
    fn decode(&mut self, bytes: &[u8], _: [Vec<u8>; 2]) -> Result<Option<Picture>, Damaged> {
        let mut sets = [Vec::new(), Vec::new()];
        let mut data = Vec::with_capacity(bytes.len() + 16);
        for unit in units(bytes) {
            match unit[0] & 31 {
                7 => sets[0] = unit.to_vec(),
                8 => sets[1] = unit.to_vec(),
                _ => {
                    let length = u32::try_from(unit.len()).map_err(|_| Damaged)?;
                    data.extend(length.to_be_bytes());
                    data.extend(unit);
                }
            }
        }
        if sets.iter().all(|set| !set.is_empty())
            && self.0.as_ref().is_none_or(|stream| stream.sets != sets)
        {
            self.0 = Some(begin(sets)?);
        }
        if data.is_empty() {
            return Ok(None);
        }
        let stream = self.0.as_ref().ok_or(Damaged)?;
        let size = data.len();
        // SAFETY: `data` outlives the block over it, which nothing frees, because decoding without
        // the asynchronous flag is done with it before it returns.
        let status = unsafe {
            let block = Owned::made(|out| {
                CMBlockBufferCreateWithMemoryBlock(
                    ptr::null(),
                    data.as_ptr().cast(),
                    size,
                    kCFAllocatorNull,
                    ptr::null(),
                    0,
                    size,
                    0,
                    out,
                )
            })?;
            let sample = Owned::made(|out| {
                CMSampleBufferCreateReady(
                    ptr::null(),
                    block.0,
                    stream.format.0,
                    1,
                    0,
                    ptr::null(),
                    1,
                    &raw const size,
                    out,
                )
            })?;
            VTDecompressionSessionDecodeFrame(
                stream.session.0.0,
                sample.0,
                0,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        };
        let decoded = stream
            .out
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if status != 0 {
            return Err(Damaged);
        }
        // A stream may show its pictures in another order than it sends them.
        let Some(buffer) = decoded.transpose()? else {
            return Ok(None);
        };
        // SAFETY: a live `CVPixelBuffer`.
        let (width, height) = unsafe {
            (
                CVPixelBufferGetWidth(buffer.0.0),
                CVPixelBufferGetHeight(buffer.0.0),
            )
        };
        Ok(Some(Picture {
            width: width as u32,
            height: height as u32,
            pixels: Pixels::Buffer(buffer),
        }))
    }
}
