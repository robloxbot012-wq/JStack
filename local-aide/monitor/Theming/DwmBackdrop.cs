using System;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Interop;

namespace LocalAideMonitor.Theming;

public enum BackdropKind
{
    None = 1,
    Mica = 2,
    Acrylic = 3,
    Tabbed = 4
}

public static class DwmBackdrop
{
    private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    private const int DWMWA_SYSTEMBACKDROP_TYPE = 38;
    private const int DWMWCP_ROUND = 2;

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    public static bool IsWindows11BackdropSupported()
        => Environment.OSVersion.Version.Major >= 10 && Environment.OSVersion.Version.Build >= 22621;

    public static void ApplyToWindow(Window window, bool isDark, bool transparencyEnabled, BackdropKind kind)
    {
        if (window == null) return;
        var helper = new WindowInteropHelper(window);
        if (helper.Handle == IntPtr.Zero) return;

        try
        {
            int darkVal = isDark ? 1 : 0;
            _ = DwmSetWindowAttribute(helper.Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref darkVal, sizeof(int));

            int roundVal = DWMWCP_ROUND;
            _ = DwmSetWindowAttribute(helper.Handle, DWMWA_WINDOW_CORNER_PREFERENCE, ref roundVal, sizeof(int));

            if (IsWindows11BackdropSupported())
            {
                int backdropVal = transparencyEnabled ? (int)kind : (int)BackdropKind.None;
                _ = DwmSetWindowAttribute(helper.Handle, DWMWA_SYSTEMBACKDROP_TYPE, ref backdropVal, sizeof(int));
            }
        }
        catch
        {
        }
    }
}
