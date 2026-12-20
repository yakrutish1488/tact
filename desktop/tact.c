#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0601
#define COBJMACROS
#define INITGUID
#include <winsock2.h>
#include <windows.h>
#include <shellapi.h>
#include <dwmapi.h>
#include <objbase.h>
#include <mmdeviceapi.h>
#include <propidl.h>
#include <functiondiscoverykeys_devpkey.h>
#include <stdio.h>
#include <wchar.h>
#include <string.h>

#define WM_TRAY_ICON (WM_USER + 1)
#define WM_RESTORE_HOST (WM_USER + 2)
#define ID_TRAY_OPEN 1001
#define ID_TRAY_HIDE 1002
#define ID_TRAY_EXIT 1003
#define IDT_ATTACH 2001
#define IDT_RECROP 2002
#define ID_HK_PLAYPAUSE 3001
#define ID_HK_NEXT 3002
#define ID_HK_PREV 3003
#define ID_HK_STOP 3004
#define IDI_APP_ICON 1
#define SERVER_PORT 4321

#ifndef MOD_NOREPEAT
#define MOD_NOREPEAT 0x4000
#endif

#ifndef DWMWA_USE_IMMERSIVE_DARK_MODE
#define DWMWA_USE_IMMERSIVE_DARK_MODE 20
#endif

static NOTIFYICONDATAW g_nid;
static PROCESS_INFORMATION g_server_pi;
static PROCESS_INFORMATION g_edge_pi;
static WINDOWPLACEMENT g_saved_wp;
static int g_has_wp = 0;
static int g_started_server = 0;
static int g_started_edge = 0;
static int g_quitting = 0;
static int g_shown_hint = 0;
static int g_attach_tries = 0;
static int g_start_hidden = 0;
static int g_edge_crop_top = 0;
static HANDLE g_job = NULL;
static HWND g_host_hwnd = NULL;
static HWND g_edge_hwnd = NULL;
static HWND g_render_hwnd = NULL;
static HBRUSH g_bg_brush = NULL;
static HICON g_icon_big = NULL;
static HICON g_icon_small = NULL;
static wchar_t g_root[MAX_PATH];

static void write_json_escaped(HANDLE out, const wchar_t *src) {
    char utf8[1024];
    int n = WideCharToMultiByte(CP_UTF8, 0, src, -1, utf8, (int)sizeof(utf8) - 1, NULL, NULL);
    if (n <= 1) return;
    utf8[n - 1] = '\0';

    char esc[2048];
    int p = 0;
    for (int i = 0; utf8[i] != '\0' && p < (int)sizeof(esc) - 8; i++) {
        unsigned char c = (unsigned char)utf8[i];
        if (c == '"' || c == '\\') {
            esc[p++] = '\\';
            esc[p++] = (char)c;
        } else if (c == '\n') {
            esc[p++] = '\\';
            esc[p++] = 'n';
        } else if (c == '\r') {
            esc[p++] = '\\';
            esc[p++] = 'r';
        } else if (c == '\t') {
            esc[p++] = '\\';
            esc[p++] = 't';
        } else if (c >= 0x20) {
            esc[p++] = (char)c;
        }
    }
    DWORD written = 0;
    WriteFile(out, esc, (DWORD)p, &written, NULL);
}

static int list_devices(void) {
    HANDLE out = GetStdHandle(STD_OUTPUT_HANDLE);
    DWORD written = 0;
    HRESULT hr = CoInitializeEx(NULL, COINIT_MULTITHREADED);
    if (FAILED(hr)) {
        WriteFile(out, "[]", 2, &written, NULL);
        return 1;
    }

    IMMDeviceEnumerator *enumerator = NULL;
    IMMDeviceCollection *collection = NULL;
    IMMDevice *def_dev = NULL;
    LPWSTR def_id = NULL;

    hr = CoCreateInstance(&CLSID_MMDeviceEnumerator, NULL, CLSCTX_ALL,
                          &IID_IMMDeviceEnumerator, (void **)&enumerator);
    if (FAILED(hr) || !enumerator) {
        WriteFile(out, "[]", 2, &written, NULL);
        CoUninitialize();
        return 1;
    }

    if (SUCCEEDED(IMMDeviceEnumerator_GetDefaultAudioEndpoint(enumerator, eRender, eConsole, &def_dev)) && def_dev) {
        IMMDevice_GetId(def_dev, &def_id);
        IMMDevice_Release(def_dev);
    }

    WriteFile(out, "[", 1, &written, NULL);
    int emitted = 0;

    if (SUCCEEDED(IMMDeviceEnumerator_EnumAudioEndpoints(enumerator, eRender, DEVICE_STATE_ACTIVE, &collection)) && collection) {
        UINT count = 0;
        IMMDeviceCollection_GetCount(collection, &count);
        for (UINT i = 0; i < count; i++) {
            IMMDevice *dev = NULL;
            if (FAILED(IMMDeviceCollection_Item(collection, i, &dev)) || !dev) continue;

            LPWSTR id = NULL;
            IPropertyStore *store = NULL;
            PROPVARIANT name;
            PropVariantInit(&name);

            IMMDevice_GetId(dev, &id);
            if (SUCCEEDED(IMMDevice_OpenPropertyStore(dev, STGM_READ, &store)) && store) {
                IPropertyStore_GetValue(store, &PKEY_Device_FriendlyName, &name);
                IPropertyStore_Release(store);
            }

            if (id && name.vt == VT_LPWSTR && name.pwszVal) {
                int is_def = (def_id && wcscmp(def_id, id) == 0) ? 1 : 0;
                if (emitted > 0) WriteFile(out, ",", 1, &written, NULL);
                WriteFile(out, "{\"id\":\"", 7, &written, NULL);
                write_json_escaped(out, id);
                WriteFile(out, "\",\"name\":\"", 10, &written, NULL);
                write_json_escaped(out, name.pwszVal);
                if (is_def) {
                    WriteFile(out, "\",\"isDefault\":true}", 19, &written, NULL);
                } else {
                    WriteFile(out, "\",\"isDefault\":false}", 20, &written, NULL);
                }
                emitted++;
            }

            PropVariantClear(&name);
            if (id) CoTaskMemFree(id);
            IMMDevice_Release(dev);
        }
        IMMDeviceCollection_Release(collection);
    }

    WriteFile(out, "]", 1, &written, NULL);
    if (def_id) CoTaskMemFree(def_id);
    IMMDeviceEnumerator_Release(enumerator);
    CoUninitialize();
    return 0;
}

static int find_in_dir(const wchar_t *dir, const wchar_t *exe_name, int depth) {
    if (depth < 0) return 0;
    wchar_t pat[MAX_PATH];
    _snwprintf(pat, MAX_PATH - 1, L"%ls\\*", dir);
    pat[MAX_PATH - 1] = L'\0';

    WIN32_FIND_DATAW fd;
    HANDLE h = FindFirstFileW(pat, &fd);
    if (h == INVALID_HANDLE_VALUE) return 0;

    int found = 0;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
            if (_wcsicmp(fd.cFileName, exe_name) == 0) {
                found = 1;
                break;
            }
        }
    } while (FindNextFileW(h, &fd));

    FindClose(h);
    if (found || depth == 0) return found;

    h = FindFirstFileW(pat, &fd);
    if (h == INVALID_HANDLE_VALUE) return 0;
    do {
        if (wcscmp(fd.cFileName, L".") == 0 || wcscmp(fd.cFileName, L"..") == 0) continue;
        if ((fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
            wchar_t sub[MAX_PATH];
            _snwprintf(sub, MAX_PATH - 1, L"%ls\\%ls", dir, fd.cFileName);
            sub[MAX_PATH - 1] = L'\0';
            if (find_in_dir(sub, exe_name, depth - 1)) {
                found = 1;
                break;
            }
        }
    } while (FindNextFileW(h, &fd));
    FindClose(h);
    return found;
}

static int has_tool(const wchar_t *exe_name) {
    wchar_t found[MAX_PATH];
    if (SearchPathW(NULL, exe_name, NULL, MAX_PATH, found, NULL) > 0) return 1;

    wchar_t base[MAX_PATH];
    wchar_t candidate[MAX_PATH];
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", base, MAX_PATH) > 0) {
        _snwprintf(candidate, MAX_PATH - 1, L"%ls\\Microsoft\\WinGet\\Links\\%ls", base, exe_name);
        candidate[MAX_PATH - 1] = L'\0';
        if (GetFileAttributesW(candidate) != INVALID_FILE_ATTRIBUTES) return 1;

        _snwprintf(candidate, MAX_PATH - 1, L"%ls\\Microsoft\\WinGet\\Packages", base);
        candidate[MAX_PATH - 1] = L'\0';
        if (find_in_dir(candidate, exe_name, 3)) return 1;
    }
    if (GetEnvironmentVariableW(L"USERPROFILE", base, MAX_PATH) > 0) {
        _snwprintf(candidate, MAX_PATH - 1, L"%ls\\scoop\\shims\\%ls", base, exe_name);
        candidate[MAX_PATH - 1] = L'\0';
        if (GetFileAttributesW(candidate) != INVALID_FILE_ATTRIBUTES) return 1;
    }
    _snwprintf(candidate, MAX_PATH - 1, L"C:\\ProgramData\\chocolatey\\bin\\%ls", exe_name);
    candidate[MAX_PATH - 1] = L'\0';
    if (GetFileAttributesW(candidate) != INVALID_FILE_ATTRIBUTES) return 1;
    _snwprintf(candidate, MAX_PATH - 1, L"C:\\ffmpeg\\bin\\%ls", exe_name);
    candidate[MAX_PATH - 1] = L'\0';
    if (GetFileAttributesW(candidate) != INVALID_FILE_ATTRIBUTES) return 1;
    return 0;
}

static void maybe_offer_deps(void) {
    if (has_tool(L"yt-dlp.exe") && has_tool(L"ffmpeg.exe")) return;

    wchar_t data_dir[MAX_PATH];
    wchar_t skip_path[MAX_PATH];
    _snwprintf(data_dir, MAX_PATH - 1, L"%ls\\data", g_root);
    data_dir[MAX_PATH - 1] = L'\0';
    _snwprintf(skip_path, MAX_PATH - 1, L"%ls\\skip_deps_prompt", data_dir);
    skip_path[MAX_PATH - 1] = L'\0';
    if (GetFileAttributesW(skip_path) != INVALID_FILE_ATTRIBUTES) return;

    int choice = MessageBoxW(
        NULL,
        L"yt-dlp или FFmpeg не установлены.\nОни нужны для поиска в SoundCloud / YouTube и генерации текста из субтитров.\n\nУстановить сейчас через winget?",
        L"tact",
        MB_YESNO | MB_ICONQUESTION
    );
    if (choice == IDYES) {
        wchar_t cmd[] = L"powershell.exe -NoExit -ExecutionPolicy Bypass -Command \"winget install --id yt-dlp.yt-dlp --source winget -e --accept-source-agreements --accept-package-agreements; winget install --id Gyan.FFmpeg --source winget -e --accept-source-agreements --accept-package-agreements; Write-Host 'Готово! Можно закрыть окно.' -ForegroundColor Green\"";
        STARTUPINFOW si;
        PROCESS_INFORMATION pi;
        memset(&si, 0, sizeof(si));
        si.cb = sizeof(si);
        memset(&pi, 0, sizeof(pi));
        if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, 0, NULL, g_root, &si, &pi)) {
            WaitForSingleObject(pi.hProcess, INFINITE);
            CloseHandle(pi.hProcess);
            CloseHandle(pi.hThread);
        }
    } else {
        CreateDirectoryW(data_dir, NULL);
        HANDLE hf = CreateFileW(skip_path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
        if (hf != INVALID_HANDLE_VALUE) CloseHandle(hf);
    }
}

static void state_file_path(wchar_t *out, size_t cap) {
    _snwprintf(out, cap - 1, L"%ls\\data\\window_state.bin", g_root);
    out[cap - 1] = L'\0';
}

static void save_window_state(HWND hwnd) {
    WINDOWPLACEMENT wp;
    memset(&wp, 0, sizeof(wp));
    wp.length = sizeof(wp);
    if (!GetWindowPlacement(hwnd, &wp)) return;
    if (IsZoomed(hwnd)) wp.showCmd = SW_SHOWMAXIMIZED;
    else wp.showCmd = SW_SHOWNORMAL;
    g_saved_wp = wp;
    g_has_wp = 1;

    wchar_t dir[MAX_PATH];
    wchar_t path[MAX_PATH];
    _snwprintf(dir, MAX_PATH - 1, L"%ls\\data", g_root);
    dir[MAX_PATH - 1] = L'\0';
    CreateDirectoryW(dir, NULL);
    state_file_path(path, MAX_PATH);

    HANDLE hf = CreateFileW(path, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf != INVALID_HANDLE_VALUE) {
        DWORD written = 0;
        WriteFile(hf, &wp, (DWORD)sizeof(wp), &written, NULL);
        CloseHandle(hf);
    }
}

static void load_window_state(void) {
    wchar_t path[MAX_PATH];
    state_file_path(path, MAX_PATH);
    HANDLE hf = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf == INVALID_HANDLE_VALUE) return;

    WINDOWPLACEMENT wp;
    DWORD rd = 0;
    BOOL ok = ReadFile(hf, &wp, (DWORD)sizeof(wp), &rd, NULL);
    CloseHandle(hf);
    if (ok && rd == sizeof(wp) && wp.length == sizeof(wp)) {
        if (MonitorFromRect(&wp.rcNormalPosition, MONITOR_DEFAULTTONULL) != NULL) {
            if (wp.showCmd != SW_SHOWMAXIMIZED) wp.showCmd = SW_SHOWNORMAL;
            g_saved_wp = wp;
            g_has_wp = 1;
        }
    }
}

static int port_open(int port) {
    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return 0;
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons((unsigned short)port);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    int ok = connect(s, (struct sockaddr *)&addr, sizeof(addr)) == 0;
    closesocket(s);
    return ok;
}

struct FindCtx {
    DWORD pid;
    HWND found;
    int strict_pid;
};

static BOOL CALLBACK enum_edge_cb(HWND hwnd, LPARAM lp) {
    struct FindCtx *ctx = (struct FindCtx *)lp;
    if (hwnd == g_host_hwnd || !IsWindowVisible(hwnd) || GetParent(hwnd) != NULL) return TRUE;
    wchar_t cls[64];
    if (GetClassNameW(hwnd, cls, 64) <= 0 || wcscmp(cls, L"Chrome_WidgetWin_1") != 0) return TRUE;

    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    wchar_t title[128];
    title[0] = L'\0';
    GetWindowTextW(hwnd, title, 128);

    if (ctx->strict_pid) {
        if (ctx->pid != 0 && pid == ctx->pid && title[0] != L'\0') {
            ctx->found = hwnd;
            return FALSE;
        }
    } else if (wcscmp(title, L"tact") == 0) {
        ctx->found = hwnd;
        return FALSE;
    }
    return TRUE;
}

struct CropCtx {
    HWND edge;
    int top_offset;
};

static BOOL CALLBACK enum_render_cb(HWND hwnd, LPARAM lp) {
    struct CropCtx *ctx = (struct CropCtx *)lp;
    wchar_t cls[64];
    if (GetClassNameW(hwnd, cls, 64) <= 0) return TRUE;
    if (wcscmp(cls, L"Chrome_RenderWidgetHostHWND") == 0) {
        g_render_hwnd = hwnd;
    }
    if (wcscmp(cls, L"Chrome_RenderWidgetHostHWND") == 0 || wcscmp(cls, L"Intermediate D3D Window") == 0) {
        RECT r_edge, r_child;
        GetWindowRect(ctx->edge, &r_edge);
        GetWindowRect(hwnd, &r_child);
        int diff = r_child.top - r_edge.top;
        if (diff >= 16 && diff <= 64) {
            ctx->top_offset = diff;
            return FALSE;
        }
    }
    return TRUE;
}

static int detect_edge_crop(HWND host, HWND edge) {
    struct CropCtx ctx;
    ctx.edge = edge;
    ctx.top_offset = 0;
    EnumChildWindows(edge, enum_render_cb, (LPARAM)&ctx);
    if (ctx.top_offset >= 16 && ctx.top_offset <= 64) return ctx.top_offset;

    HDC hdc = GetDC(host);
    int dpi = hdc ? GetDeviceCaps(hdc, LOGPIXELSY) : 96;
    if (hdc) ReleaseDC(host, hdc);
    if (dpi < 96) dpi = 96;
    return MulDiv(35, dpi, 96);
}

static void resize_edge(HWND host) {
    if (!g_edge_hwnd || !IsWindow(g_edge_hwnd)) return;
    RECT rc;
    GetClientRect(host, &rc);
    int w = rc.right - rc.left;
    int h = rc.bottom - rc.top;
    if (w > 0 && h > 0) {
        int crop = g_edge_crop_top;
        SetWindowPos(g_edge_hwnd, NULL, 0, -crop, w, h + crop, SWP_NOZORDER | SWP_NOACTIVATE);
    }
}

static void attach_edge_if_ready(HWND host) {
    if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
        KillTimer(host, IDT_ATTACH);
        return;
    }

    struct FindCtx ctx;
    ctx.pid = g_started_edge ? g_edge_pi.dwProcessId : 0;
    ctx.found = NULL;
    ctx.strict_pid = 1;
    if (ctx.pid != 0) EnumWindows(enum_edge_cb, (LPARAM)&ctx);
    if (!ctx.found) {
        ctx.strict_pid = 0;
        EnumWindows(enum_edge_cb, (LPARAM)&ctx);
    }

    if (ctx.found) {
        g_edge_hwnd = ctx.found;
        g_edge_crop_top = detect_edge_crop(host, g_edge_hwnd);

        LONG_PTR style = GetWindowLongPtrW(g_edge_hwnd, GWL_STYLE);
        style &= ~(WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU | WS_POPUP);
        style |= WS_CHILD | WS_VISIBLE;
        SetWindowLongPtrW(g_edge_hwnd, GWL_STYLE, style);
        SetParent(g_edge_hwnd, host);

        RECT rc;
        GetClientRect(host, &rc);
        SetWindowPos(g_edge_hwnd, NULL, 0, -g_edge_crop_top,
                     rc.right - rc.left, (rc.bottom - rc.top) + g_edge_crop_top,
                     SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW);
        KillTimer(host, IDT_ATTACH);
        // Re-measure once after Chromium finishes creating its render viewport.
        SetTimer(host, IDT_RECROP, 450, NULL);

        if (g_start_hidden) {
            ShowWindow(host, SW_HIDE);
            g_start_hidden = 0;
        }
    } else {
        g_attach_tries++;
        if (g_attach_tries > 60) {
            KillTimer(host, IDT_ATTACH);
        }
    }
}

static void launch_edge_app(HWND host) {
    const wchar_t *browsers[] = {
        L"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        L"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        L"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
        NULL
    };

    wchar_t cmd[MAX_PATH * 3];
    int i = 0;
    int launched = 0;
    while (browsers[i] != NULL && launched == 0) {
        if (GetFileAttributesW(browsers[i]) != INVALID_FILE_ATTRIBUTES) {
            _snwprintf(cmd, sizeof(cmd) / sizeof(cmd[0]) - 1,
                       L"\"%ls\" --app=http://127.0.0.1:%d --window-size=1100,740 "
                       L"--disable-extensions --no-first-run "
                       L"--disable-background-timer-throttling "
                       L"--disable-renderer-backgrounding "
                       L"--disable-backgrounding-occluded-windows "
                       L"--enable-features=HardwareMediaKeyHandling,MediaSessionService "
                       L"--autoplay-policy=no-user-gesture-required "
                       L"--user-data-dir=\"%ls\\data\\window\"",
                       browsers[i], SERVER_PORT, g_root);
            cmd[sizeof(cmd) / sizeof(cmd[0]) - 1] = L'\0';

            STARTUPINFOW si;
            memset(&si, 0, sizeof(si));
            si.cb = sizeof(si);
            si.dwFlags = STARTF_USESHOWWINDOW;
            si.wShowWindow = g_start_hidden ? SW_HIDE : SW_SHOWNOACTIVATE;
            memset(&g_edge_pi, 0, sizeof(g_edge_pi));

            if (CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NEW_PROCESS_GROUP, NULL, g_root, &si, &g_edge_pi)) {
                g_started_edge = 1;
                launched = 1;
                g_attach_tries = 0;
                SetTimer(host, IDT_ATTACH, 150, NULL);
            }
        }
        i++;
    }

    if (!launched) {
        wchar_t url[64];
        _snwprintf(url, 63, L"http://127.0.0.1:%d", SERVER_PORT);
        url[63] = L'\0';
        ShellExecuteW(NULL, L"open", url, NULL, NULL, SW_SHOWNORMAL);
    }
}

static void show_host(HWND hwnd) {
    if (g_has_wp) {
        SetWindowPlacement(hwnd, &g_saved_wp);
        ShowWindow(hwnd, g_saved_wp.showCmd == SW_SHOWMAXIMIZED ? SW_SHOWMAXIMIZED : SW_SHOW);
    } else {
        ShowWindow(hwnd, SW_SHOW);
    }
    SetForegroundWindow(hwnd);
    if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
        resize_edge(hwnd);
        SetFocus(g_edge_hwnd);
    } else {
        launch_edge_app(hwnd);
    }
}

static void hide_to_tray(HWND hwnd) {
    save_window_state(hwnd);
    ShowWindow(hwnd, SW_HIDE);
    if (!g_shown_hint) {
        g_shown_hint = 1;
        NOTIFYICONDATAW tip;
        memset(&tip, 0, sizeof(tip));
        tip.cbSize = sizeof(tip);
        tip.hWnd = hwnd;
        tip.uID = 1;
        tip.uFlags = NIF_INFO;
        tip.dwInfoFlags = NIIF_NONE;
        wcsncpy(tip.szInfoTitle, L"tact", (sizeof(tip.szInfoTitle) / sizeof(tip.szInfoTitle[0])) - 1);
        wcsncpy(tip.szInfo, L"Плеер свёрнут в скрытые значки и продолжает играть.",
                (sizeof(tip.szInfo) / sizeof(tip.szInfo[0])) - 1);
        Shell_NotifyIconW(NIM_MODIFY, &tip);
    }
}

static DWORD WINAPI media_key_thread(LPVOID param) {
    UINT hk_id = (UINT)(UINT_PTR)param;
    const char *action = "toggle";
    if (hk_id == ID_HK_NEXT) action = "next";
    else if (hk_id == ID_HK_PREV) action = "prev";
    else if (hk_id == ID_HK_STOP) action = "pause";

    char body[64];
    int blen = _snprintf(body, sizeof(body) - 1, "{\"action\":\"%s\"}", action);
    if (blen <= 0) return 0;
    body[blen] = '\0';

    SOCKET s = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s == INVALID_SOCKET) return 0;
    DWORD timeout = 1200;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof(timeout));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char *)&timeout, sizeof(timeout));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_port = htons(SERVER_PORT);
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);

    if (connect(s, (struct sockaddr *)&addr, sizeof(addr)) == 0) {
        char req[256];
        int rlen = _snprintf(
            req, sizeof(req) - 1,
            "POST /api/media-key HTTP/1.1\r\n"
            "Host: 127.0.0.1:%d\r\n"
            "Content-Type: application/json\r\n"
            "Content-Length: %d\r\n"
            "Connection: close\r\n\r\n%s",
            SERVER_PORT, blen, body
        );
        if (rlen > 0) send(s, req, rlen, 0);
    }
    closesocket(s);
    return 0;
}

static void register_media_hotkeys(HWND hwnd) {
    RegisterHotKey(hwnd, ID_HK_PLAYPAUSE, MOD_NOREPEAT, VK_MEDIA_PLAY_PAUSE);
    RegisterHotKey(hwnd, ID_HK_NEXT, MOD_NOREPEAT, VK_MEDIA_NEXT_TRACK);
    RegisterHotKey(hwnd, ID_HK_PREV, MOD_NOREPEAT, VK_MEDIA_PREV_TRACK);
    RegisterHotKey(hwnd, ID_HK_STOP, MOD_NOREPEAT, VK_MEDIA_STOP);
}

static void unregister_media_hotkeys(HWND hwnd) {
    UnregisterHotKey(hwnd, ID_HK_PLAYPAUSE);
    UnregisterHotKey(hwnd, ID_HK_NEXT);
    UnregisterHotKey(hwnd, ID_HK_PREV);
    UnregisterHotKey(hwnd, ID_HK_STOP);
}

static LRESULT CALLBACK host_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_HOTKEY) {
        if (wp == ID_HK_PLAYPAUSE || wp == ID_HK_NEXT || wp == ID_HK_PREV || wp == ID_HK_STOP) {
            HANDLE th = CreateThread(NULL, 0, media_key_thread, (LPVOID)(UINT_PTR)wp, 0, NULL);
            if (th) CloseHandle(th);
            return 0;
        }
    }
    if (msg == WM_RESTORE_HOST) {
        show_host(hwnd);
        return 0;
    }
    if (msg == WM_SIZE) {
        if (wp != SIZE_MINIMIZED) resize_edge(hwnd);
        return 0;
    }
    if (msg == WM_SETFOCUS) {
        if (g_render_hwnd && IsWindow(g_render_hwnd)) SetFocus(g_render_hwnd);
        else if (g_edge_hwnd && IsWindow(g_edge_hwnd)) SetFocus(g_edge_hwnd);
        return 0;
    }
    if (msg == WM_ACTIVATE) {
        if (LOWORD(wp) != WA_INACTIVE) {
            if (g_render_hwnd && IsWindow(g_render_hwnd)) SetFocus(g_render_hwnd);
            else if (g_edge_hwnd && IsWindow(g_edge_hwnd)) SetFocus(g_edge_hwnd);
        }
        return 0;
    }
    if (msg == WM_INPUTLANGCHANGEREQUEST || msg == WM_INPUTLANGCHANGE) {
        if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
            PostMessageW(g_edge_hwnd, msg, wp, lp);
        }
        if (g_render_hwnd && IsWindow(g_render_hwnd)) {
            PostMessageW(g_render_hwnd, msg, wp, lp);
        }
        return DefWindowProcW(hwnd, msg, wp, lp);
    }
    if (msg == WM_APPCOMMAND && (HWND)wp == hwnd) {
        if (g_render_hwnd && IsWindow(g_render_hwnd)) {
            PostMessageW(g_render_hwnd, msg, (WPARAM)g_render_hwnd, lp);
            return TRUE;
        }
        if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
            PostMessageW(g_edge_hwnd, msg, (WPARAM)g_edge_hwnd, lp);
            return TRUE;
        }
    }
    if (msg == WM_GETMINMAXINFO) {
        MINMAXINFO *mmi = (MINMAXINFO *)lp;
        mmi->ptMinTrackSize.x = 640;
        mmi->ptMinTrackSize.y = 480;
        return 0;
    }
    if (msg == WM_TIMER && wp == IDT_ATTACH) {
        attach_edge_if_ready(hwnd);
        return 0;
    }
    if (msg == WM_TIMER && wp == IDT_RECROP) {
        KillTimer(hwnd, IDT_RECROP);
        if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
            int next_crop = detect_edge_crop(hwnd, g_edge_hwnd);
            if (next_crop != g_edge_crop_top) {
                g_edge_crop_top = next_crop;
                resize_edge(hwnd);
            }
        }
        return 0;
    }
    if (msg == WM_CLOSE) {
        if (!g_quitting) {
            hide_to_tray(hwnd);
            return 0;
        }
    }
    if (msg == WM_TRAY_ICON) {
        if (lp == WM_LBUTTONDBLCLK || lp == WM_LBUTTONUP) {
            if (IsWindowVisible(hwnd)) {
                SetForegroundWindow(hwnd);
            } else {
                show_host(hwnd);
            }
        } else if (lp == WM_RBUTTONUP) {
            POINT pt;
            GetCursorPos(&pt);
            HMENU menu = CreatePopupMenu();
            AppendMenuW(menu, MF_STRING, ID_TRAY_OPEN, L"Открыть tact");
            if (IsWindowVisible(hwnd)) {
                AppendMenuW(menu, MF_STRING, ID_TRAY_HIDE, L"Свернуть в трей");
            }
            AppendMenuW(menu, MF_SEPARATOR, 0, NULL);
            AppendMenuW(menu, MF_STRING, ID_TRAY_EXIT, L"Выход");
            SetForegroundWindow(hwnd);
            TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, pt.x, pt.y, 0, hwnd, NULL);
            DestroyMenu(menu);
        }
        return 0;
    }
    if (msg == WM_COMMAND) {
        if (LOWORD(wp) == ID_TRAY_OPEN) {
            show_host(hwnd);
        } else if (LOWORD(wp) == ID_TRAY_HIDE) {
            hide_to_tray(hwnd);
        } else if (LOWORD(wp) == ID_TRAY_EXIT) {
            if (IsWindowVisible(hwnd)) save_window_state(hwnd);
            g_quitting = 1;
            KillTimer(hwnd, IDT_ATTACH);
            KillTimer(hwnd, IDT_RECROP);
            if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
                PostMessageW(g_edge_hwnd, WM_CLOSE, 0, 0);
            }
            DestroyWindow(hwnd);
        }
        return 0;
    }
    if (msg == WM_DESTROY) {
        unregister_media_hotkeys(hwnd);
        Shell_NotifyIconW(NIM_DELETE, &g_nid);
        if (g_edge_hwnd && IsWindow(g_edge_hwnd)) {
            DWORD owner_pid = 0;
            GetWindowThreadProcessId(g_edge_hwnd, &owner_pid);
            if (owner_pid != 0 && (!g_started_edge || owner_pid != g_edge_pi.dwProcessId)) {
                HANDLE hp = OpenProcess(SYNCHRONIZE | PROCESS_TERMINATE, FALSE, owner_pid);
                if (hp) {
                    if (WaitForSingleObject(hp, 800) == WAIT_TIMEOUT) TerminateProcess(hp, 0);
                    CloseHandle(hp);
                }
            }
        }
        if (g_started_edge) {
            WaitForSingleObject(g_edge_pi.hProcess, 1200);
            TerminateProcess(g_edge_pi.hProcess, 0);
            CloseHandle(g_edge_pi.hProcess);
            CloseHandle(g_edge_pi.hThread);
            g_started_edge = 0;
        }
        if (g_started_server) {
            TerminateProcess(g_server_pi.hProcess, 0);
            CloseHandle(g_server_pi.hProcess);
            CloseHandle(g_server_pi.hThread);
            g_started_server = 0;
        }
        if (g_job) {
            CloseHandle(g_job);
            g_job = NULL;
        }
        if (g_bg_brush) {
            DeleteObject(g_bg_brush);
            g_bg_brush = NULL;
        }
        if (g_icon_big) {
            DestroyIcon(g_icon_big);
            g_icon_big = NULL;
        }
        if (g_icon_small) {
            DestroyIcon(g_icon_small);
            g_icon_small = NULL;
        }
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static int find_node_exe(wchar_t *out, size_t cap) {
    if (SearchPathW(NULL, L"node.exe", NULL, (DWORD)cap, out, NULL) > 0) return 1;

    const wchar_t *fixed[] = {
        L"C:\\Program Files\\nodejs\\node.exe",
        L"C:\\Program Files (x86)\\nodejs\\node.exe",
        NULL
    };
    for (int i = 0; fixed[i] != NULL; i++) {
        if (GetFileAttributesW(fixed[i]) != INVALID_FILE_ATTRIBUTES) {
            _snwprintf(out, cap - 1, L"%ls", fixed[i]);
            out[cap - 1] = L'\0';
            return 1;
        }
    }

    wchar_t base[MAX_PATH];
    if (GetEnvironmentVariableW(L"LOCALAPPDATA", base, MAX_PATH) > 0) {
        _snwprintf(out, cap - 1, L"%ls\\Programs\\nodejs\\node.exe", base);
        out[cap - 1] = L'\0';
        if (GetFileAttributesW(out) != INVALID_FILE_ATTRIBUTES) return 1;

        _snwprintf(out, cap - 1, L"%ls\\Microsoft\\WinGet\\Links\\node.exe", base);
        out[cap - 1] = L'\0';
        if (GetFileAttributesW(out) != INVALID_FILE_ATTRIBUTES) return 1;
    }
    if (GetEnvironmentVariableW(L"NVM_SYMLINK", base, MAX_PATH) > 0) {
        _snwprintf(out, cap - 1, L"%ls\\node.exe", base);
        out[cap - 1] = L'\0';
        if (GetFileAttributesW(out) != INVALID_FILE_ATTRIBUTES) return 1;
    }
    return 0;
}

static int start_node_server(void) {
    wchar_t node_exe[MAX_PATH];
    if (!find_node_exe(node_exe, MAX_PATH)) {
        MessageBoxW(
            NULL,
            L"Node.js не найден.\nУстановите Node.js LTS (>= 22.13) командой:\nwinget install --id OpenJS.NodeJS.LTS --source winget -e\nили с сайта https://nodejs.org/",
            L"tact",
            MB_OK | MB_ICONERROR
        );
        return 0;
    }

    wchar_t data_dir[MAX_PATH];
    wchar_t log_path[MAX_PATH];
    _snwprintf(data_dir, MAX_PATH - 1, L"%ls\\data", g_root);
    data_dir[MAX_PATH - 1] = L'\0';
    CreateDirectoryW(data_dir, NULL);
    _snwprintf(log_path, MAX_PATH - 1, L"%ls\\server.log", data_dir);
    log_path[MAX_PATH - 1] = L'\0';

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE log_file = CreateFileW(log_path, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                  &sa, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);

    wchar_t srv_cmd[MAX_PATH * 2 + 64];
    _snwprintf(srv_cmd, sizeof(srv_cmd) / sizeof(srv_cmd[0]) - 1,
               L"\"%ls\" \"%ls\\server\\server.js\"", node_exe, g_root);
    srv_cmd[sizeof(srv_cmd) / sizeof(srv_cmd[0]) - 1] = L'\0';

    STARTUPINFOW si;
    memset(&si, 0, sizeof(si));
    si.cb = sizeof(si);
    if (log_file != INVALID_HANDLE_VALUE) {
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdOutput = log_file;
        si.hStdError = log_file;
        si.hStdInput = NULL;
    }
    memset(&g_server_pi, 0, sizeof(g_server_pi));

    BOOL ok = CreateProcessW(NULL, srv_cmd, NULL, NULL, (log_file != INVALID_HANDLE_VALUE),
                             CREATE_NO_WINDOW, NULL, g_root, &si, &g_server_pi);
    if (log_file != INVALID_HANDLE_VALUE) CloseHandle(log_file);
    if (!ok) {
        MessageBoxW(NULL, L"Не удалось запустить сервер Node.js.", L"tact", MB_OK | MB_ICONERROR);
        return 0;
    }

    g_started_server = 1;
    // Bind server to a kill-on-close Job Object so node.exe exits even if tact.exe is force-killed
    g_job = CreateJobObjectW(NULL, NULL);
    if (g_job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION jeli;
        memset(&jeli, 0, sizeof(jeli));
        jeli.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if (SetInformationJobObject(g_job, JobObjectExtendedLimitInformation, &jeli, sizeof(jeli))) {
            AssignProcessToJobObject(g_job, g_server_pi.hProcess);
        } else {
            CloseHandle(g_job);
            g_job = NULL;
        }
    }
    for (int tries = 0; tries < 100; tries++) {
        if (port_open(SERVER_PORT)) return 1;
        if (WaitForSingleObject(g_server_pi.hProcess, 0) == WAIT_OBJECT_0) break;
        Sleep(100);
    }

    MessageBoxW(
        NULL,
        L"Сервер tact не запустился на порту 4321.\nПроверьте, что установлен Node.js >= 22.13, и посмотрите data\\server.log.",
        L"tact",
        MB_OK | MB_ICONERROR
    );
    return 0;
}

int WINAPI WinMain(HINSTANCE inst, HINSTANCE prev, LPSTR cmd, int show) {
    (void)prev;
    (void)show;

    if (cmd && strstr(cmd, "--devices") != NULL) {
        return list_devices();
    }
    if (cmd && strstr(cmd, "--hidden") != NULL) {
        g_start_hidden = 1;
    }

    SetProcessDPIAware();

    HANDLE mutex = CreateMutexW(NULL, TRUE, L"Local\\TactMusicPlayerInstance");
    if (mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
        HWND existing = FindWindowW(L"TactHostClass", L"tact");
        if (existing) PostMessageW(existing, WM_RESTORE_HOST, 0, 0);
        CloseHandle(mutex);
        return 0;
    }

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        if (mutex) CloseHandle(mutex);
        return 1;
    }

    GetModuleFileNameW(NULL, g_root, MAX_PATH);
    wchar_t *sep = wcsrchr(g_root, L'\\');
    if (sep) *sep = L'\0';
    sep = wcsrchr(g_root, L'\\');
    if (sep) *sep = L'\0';

    maybe_offer_deps();
    load_window_state();

    if (!port_open(SERVER_PORT)) {
        if (!start_node_server()) {
            WSACleanup();
            if (mutex) CloseHandle(mutex);
            return 1;
        }
    }

    g_bg_brush = CreateSolidBrush(RGB(13, 14, 16));
    g_icon_big = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON,
                                   GetSystemMetrics(SM_CXICON), GetSystemMetrics(SM_CYICON), LR_DEFAULTCOLOR);
    g_icon_small = (HICON)LoadImageW(inst, MAKEINTRESOURCEW(IDI_APP_ICON), IMAGE_ICON,
                                     GetSystemMetrics(SM_CXSMICON), GetSystemMetrics(SM_CYSMICON), LR_DEFAULTCOLOR);
    if (!g_icon_big) g_icon_big = LoadIconW(NULL, MAKEINTRESOURCEW(32512));
    if (!g_icon_small) g_icon_small = LoadIconW(NULL, MAKEINTRESOURCEW(32512));

    WNDCLASSEXW wc;
    memset(&wc, 0, sizeof(wc));
    wc.cbSize = sizeof(wc);
    wc.lpfnWndProc = host_proc;
    wc.hInstance = inst;
    wc.lpszClassName = L"TactHostClass";
    wc.hIcon = g_icon_big;
    wc.hIconSm = g_icon_small;
    wc.hCursor = LoadCursorW(NULL, MAKEINTRESOURCEW(32512));
    wc.hbrBackground = g_bg_brush;
    RegisterClassExW(&wc);

    g_host_hwnd = CreateWindowW(
        wc.lpszClassName, L"tact",
        WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
        CW_USEDEFAULT, CW_USEDEFAULT, 1120, 750,
        NULL, NULL, inst, NULL
    );

    SendMessageW(g_host_hwnd, WM_SETICON, ICON_BIG, (LPARAM)g_icon_big);
    SendMessageW(g_host_hwnd, WM_SETICON, ICON_SMALL, (LPARAM)g_icon_small);

    BOOL dark = TRUE;
    DwmSetWindowAttribute(g_host_hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));

    memset(&g_nid, 0, sizeof(g_nid));
    g_nid.cbSize = sizeof(g_nid);
    g_nid.hWnd = g_host_hwnd;
    g_nid.uID = 1;
    g_nid.uFlags = NIF_ICON | NIF_MESSAGE | NIF_TIP;
    g_nid.uCallbackMessage = WM_TRAY_ICON;
    g_nid.hIcon = g_icon_small;
    wcsncpy(g_nid.szTip, L"tact", (sizeof(g_nid.szTip) / sizeof(g_nid.szTip[0])) - 1);
    Shell_NotifyIconW(NIM_ADD, &g_nid);
    register_media_hotkeys(g_host_hwnd);

    if (!g_start_hidden) {
        if (g_has_wp) {
            SetWindowPlacement(g_host_hwnd, &g_saved_wp);
            ShowWindow(g_host_hwnd, g_saved_wp.showCmd == SW_SHOWMAXIMIZED ? SW_SHOWMAXIMIZED : SW_SHOW);
        } else {
            ShowWindow(g_host_hwnd, SW_SHOW);
        }
        UpdateWindow(g_host_hwnd);
    }

    launch_edge_app(g_host_hwnd);

    MSG msg;
    while (GetMessageW(&msg, NULL, 0, 0) > 0) {
        TranslateMessage(&msg);
        DispatchMessageW(&msg);
    }

    WSACleanup();
    if (mutex) CloseHandle(mutex);
    return 0;
}
