// Windows 7 desktop acquisition. Capture the composited display; CAPTUREBLT can
// briefly remove the physical cursor on every grab on Windows 7 display drivers.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <objidl.h>
#include <gdiplus.h>
#include <dwmapi.h>
#include <d3d9.h>
#include <cstdlib>
#include <cstring>
#include <shellapi.h>

struct Dib {
  HDC dc = nullptr;
  HBITMAP bitmap = nullptr;
  HGDIOBJ original = nullptr;
  void *pixels = nullptr;
  bool create(int width, int height) {
    BITMAPINFO info = {};
    info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    info.bmiHeader.biWidth = width;
    info.bmiHeader.biHeight = -height;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    dc = CreateCompatibleDC(nullptr);
    if (!dc) return false;
    bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!bitmap) return false;
    original = SelectObject(dc, bitmap);
    return original && original != HGDI_ERROR;
  }
  ~Dib() {
    if (original) SelectObject(dc, original);
    if (bitmap) DeleteObject(bitmap);
    if (dc) DeleteDC(dc);
  }
};

struct FrontBuffer {
  HWND window = nullptr;
  IDirect3D9 *api = nullptr;
  IDirect3DDevice9 *device = nullptr;
  IDirect3DSurface9 *surface = nullptr;
  ~FrontBuffer() { reset(); }
  void reset() {
    if (surface) { surface->Release(); surface = nullptr; }
    if (device) { device->Release(); device = nullptr; }
    if (api) { api->Release(); api = nullptr; }
    if (window) { DestroyWindow(window); window = nullptr; }
  }
  bool open(HMONITOR monitor, int width, int height) {
    api = Direct3DCreate9(D3D_SDK_VERSION);
    if (!api) return false;
    UINT adapter = 0;
    while (adapter < api->GetAdapterCount() && api->GetAdapterMonitor(adapter) != monitor) ++adapter;
    if (adapter == api->GetAdapterCount()) return false;
    D3DDISPLAYMODE mode = {};
    if (FAILED(api->GetAdapterDisplayMode(adapter, &mode)) || mode.Width != (UINT)width || mode.Height != (UINT)height) return false;
    D3DPRESENT_PARAMETERS params = {};
    params.Windowed = TRUE;
    params.BackBufferWidth = params.BackBufferHeight = 1;
    params.SwapEffect = D3DSWAPEFFECT_DISCARD;
    window = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, L"STATIC", L"", WS_POPUP,
                             0, 0, 1, 1, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr);
    if (!window) return false;
    params.hDeviceWindow = window;
    if (FAILED(api->CreateDevice(adapter, D3DDEVTYPE_HAL, params.hDeviceWindow, D3DCREATE_SOFTWARE_VERTEXPROCESSING,
                                 &params, &device))) return false;
    return SUCCEEDED(device->CreateOffscreenPlainSurface(mode.Width, mode.Height, D3DFMT_A8R8G8B8,
                                                         D3DPOOL_SYSTEMMEM, &surface, nullptr));
  }
  bool copy(void *dest, HMONITOR monitor, int width, int height) {
    MSG message;
    while (window && PeekMessageW(&message, window, 0, 0, PM_REMOVE)) DispatchMessageW(&message);
    if (!surface && !open(monitor, width, height)) return false;
    if (FAILED(device->GetFrontBufferData(0, surface))) return false;
    // GetFrontBufferData requires A8R8G8B8. GetDC rejects that format.
    // Lock the system-memory surface and respect any driver row padding.
    D3DLOCKED_RECT locked = {};
    if (FAILED(surface->LockRect(&locked, nullptr, D3DLOCK_READONLY))) return false;
    const int stride = width * 4;
    const bool readable = locked.pBits && locked.Pitch >= stride;
    if (readable && locked.Pitch == stride) {
      memcpy(dest, locked.pBits, (size_t)stride * height);
    } else if (readable) {
      auto *row = static_cast<const BYTE*>(locked.pBits);
      auto *out = static_cast<BYTE*>(dest);
      for (int y = 0; y < height; ++y, row += locked.Pitch, out += stride) memcpy(out, row, stride);
    }
    return SUCCEEDED(surface->UnlockRect()) && readable;
  }
};

static void drawCursor(HDC dc, const RECT &monitor) {
  CURSORINFO cursor = {sizeof(CURSORINFO), 0, nullptr, {}};
  if (!GetCursorInfo(&cursor) || !(cursor.flags & CURSOR_SHOWING)) return;
  ICONINFO icon = {};
  if (!GetIconInfo(cursor.hCursor, &icon)) return;
  DrawIconEx(dc, cursor.ptScreenPos.x - monitor.left - (int)icon.xHotspot,
             cursor.ptScreenPos.y - monitor.top - (int)icon.yHotspot, cursor.hCursor, 0, 0, 0, nullptr, DI_NORMAL);
  if (icon.hbmColor) DeleteObject(icon.hbmColor);
  if (icon.hbmMask) DeleteObject(icon.hbmMask);
}

static bool emitJpeg(Gdiplus::Bitmap &image, IStream *stream) {
  const CLSID jpeg = {0x557cf401, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
  LARGE_INTEGER start = {};
  ULARGE_INTEGER size = {};
  if (FAILED(stream->SetSize(size)) || FAILED(stream->Seek(start, STREAM_SEEK_SET, nullptr))) return false;
  ULONG quality = 84;
  Gdiplus::EncoderParameters options = {};
  options.Count = 1;
  options.Parameter[0] = {Gdiplus::EncoderQuality, 1, Gdiplus::EncoderParameterValueTypeLong, &quality};
  if (image.Save(stream, &jpeg, &options) != Gdiplus::Ok) return false;
  STATSTG stats = {};
  HGLOBAL memory;
  if (FAILED(stream->Stat(&stats, STATFLAG_NONAME)) || stats.cbSize.QuadPart < 4 || stats.cbSize.QuadPart > 4*1024*1024 ||
      FAILED(GetHGlobalFromStream(stream, &memory))) return false;
  const void *data = GlobalLock(memory);
  DWORD written = 0;
  const bool ok = data && WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), data, stats.cbSize.LowPart, &written, nullptr) && written == stats.cbSize.LowPart;
  if (data) GlobalUnlock(memory);
  return ok;
}

static bool capture(const RECT &bounds) {
  const int width = bounds.right - bounds.left, height = bounds.bottom - bounds.top;
  const HMONITOR monitor = MonitorFromRect(&bounds, MONITOR_DEFAULTTONULL);
  MONITORINFO info = {sizeof(MONITORINFO), {}, {}, 0};
  if (!monitor || !GetMonitorInfoW(monitor, &info) || !EqualRect(&bounds, &info.rcMonitor)) return false;
  const double sx = 1920. / width, sy = 1080. / height;
  const double fit = sx < sy ? sx : sy;
  const double scale = fit < 1. ? fit : 1.;
  const int outWidth = (int)(width * scale) & ~1, outHeight = (int)(height * scale) & ~1;
  Dib source, small;
  const bool resize = width != outWidth || height != outHeight;
  if (!source.create(width, height) || (resize && !small.create(outWidth, outHeight))) return false;
  if (resize) { SetStretchBltMode(small.dc, HALFTONE); SetBrushOrgEx(small.dc, 0, 0, nullptr); }
  Dib &output = resize ? small : source;
  Gdiplus::Bitmap image(outWidth, outHeight, outWidth * 4, PixelFormat32bppRGB, (BYTE*)output.pixels);
  const size_t bytes = (size_t)outWidth * outHeight * 4;
  void *previous = malloc(bytes);
  IStream *stream = nullptr;
  if (!previous || FAILED(CreateStreamOnHGlobal(nullptr, TRUE, &stream))) { free(previous); return false; }
  FrontBuffer front;
  ULONGLONG lastSent = 0;
  bool sent = false;
  for (;;) {
    const ULONGLONG now = GetTickCount64();
    BOOL composition = FALSE;
    if (FAILED(DwmIsCompositionEnabled(&composition))) break;
    if (composition) {
      front.reset();
      HDC desktop = GetDC(nullptr);
      const bool copied = desktop && BitBlt(source.dc, 0, 0, width, height, desktop, bounds.left, bounds.top, SRCCOPY);
      if (desktop) ReleaseDC(nullptr, desktop);
      if (!copied) break;
    } else if (!front.copy(source.pixels, monitor, width, height)) {
      // Without DWM the actual front buffer includes layered windows that an
      // SRCCOPY from the desktop DC would miss.
      break;
    }
    drawCursor(source.dc, bounds);
    if (resize && !StretchBlt(small.dc, 0, 0, outWidth, outHeight, source.dc, 0, 0, width, height, SRCCOPY)) break;
    GdiFlush();
    if (!sent || now - lastSent >= 1000 || memcmp(previous, output.pixels, bytes)) {
      if (!emitJpeg(image, stream)) break;
      memcpy(previous, output.pixels, bytes);
      lastSent = now;
      sent = true;
    }
    const ULONGLONG elapsed = GetTickCount64() - now;
    if (elapsed < 67) Sleep((DWORD)(67 - elapsed));
  }
  stream->Release();
  free(previous);
  return false;
}

static int run() {
  int argc = 0;
  wchar_t **argv = CommandLineToArgvW(GetCommandLineW(), &argc);
  if (!argv || argc != 5) return 1;
  const int x = _wtoi(argv[1]), y = _wtoi(argv[2]), w = _wtoi(argv[3]), h = _wtoi(argv[4]);
  LocalFree(argv);
  if (abs(x) > 100000 || abs(y) > 100000 || w < 32 || h < 32 || w > 32768 || h > 32768) return 1;
  SetProcessDPIAware();
  if (FAILED(CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED))) return 1;
  Gdiplus::GdiplusStartupInput input;
  ULONG_PTR token;
  if (Gdiplus::GdiplusStartup(&token, &input, nullptr) != Gdiplus::Ok) return 1;
  capture({x, y, x + w, y + h});
  Gdiplus::GdiplusShutdown(token);
  CoUninitialize();
  return 1;
}

extern "C" void capture_entry() { ExitProcess(run()); }
