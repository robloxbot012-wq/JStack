# Generates a crisp multi-resolution Windows .ico (16, 32, 48, 64, 128, 256) for Local-Aide Monitor
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$outIco = Join-Path $PSScriptRoot 'app.ico'

function New-SquirclePath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $path.AddArc($x, $y, $d, $d, 180, 90)
    $path.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $path.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $path.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $path.CloseFigure()
    return $path
}

function Render-IconPng([int]$size) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $g.Clear([System.Drawing.Color]::Transparent)

    $pad = [float]($size * 0.05)
    $w = [float]($size - $pad * 2)
    $r = [float]($w * 0.23)

    # 1. Dark slate squircle base
    $bgPath = New-SquirclePath $pad $pad $w $w $r
    $bgBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        [System.Drawing.PointF]::new($pad, $pad),
        [System.Drawing.PointF]::new($pad, [float]($pad + $w)),
        [System.Drawing.Color]::FromArgb(255, 24, 30, 40),
        [System.Drawing.Color]::FromArgb(255, 11, 15, 21)
    )
    $g.FillPath($bgBrush, $bgPath)

    # 2. Subtle inner rim highlight
    $rimW = [float][Math]::Max(1.0, $size * 0.025)
    $rimPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(140, 68, 79, 96), $rimW)
    $g.DrawPath($rimPen, $bgPath)

    # 3. Subtle emerald glow behind sparkline
    $glowBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(36, 63, 185, 80))
    $g.FillEllipse($glowBrush, [float]($size * 0.16), [float]($size * 0.24), [float]($size * 0.68), [float]($size * 0.52))

    # 4. Crisp telemetry pulse / sparkline (emerald -> cyan)
    $pts = [System.Drawing.PointF[]]@(
        [System.Drawing.PointF]::new([float]($size * 0.18), [float]($size * 0.58)),
        [System.Drawing.PointF]::new([float]($size * 0.34), [float]($size * 0.58)),
        [System.Drawing.PointF]::new([float]($size * 0.44), [float]($size * 0.30)),
        [System.Drawing.PointF]::new([float]($size * 0.56), [float]($size * 0.68)),
        [System.Drawing.PointF]::new([float]($size * 0.68), [float]($size * 0.40)),
        [System.Drawing.PointF]::new([float]($size * 0.82), [float]($size * 0.40))
    )
    $pulseBrush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
        [System.Drawing.PointF]::new([float]($size * 0.18), 0),
        [System.Drawing.PointF]::new([float]($size * 0.82), 0),
        [System.Drawing.Color]::FromArgb(255, 63, 185, 80),
        [System.Drawing.Color]::FromArgb(255, 88, 166, 255)
    )
    $pulseW = [float][Math]::Max(1.8, $size * 0.085)
    $pulsePen = New-Object System.Drawing.Pen($pulseBrush, $pulseW)
    $pulsePen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pulsePen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pulsePen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $g.DrawLines($pulsePen, $pts)

    # 5. Live dot at end of pulse + 3 tiny slot dots at bottom
    $dotR = [float][Math]::Max(1.6, $size * 0.065)
    $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 130, 210, 255))
    $g.FillEllipse($dotBrush, [float]($size * 0.82 - $dotR), [float]($size * 0.40 - $dotR), [float]($dotR * 2), [float]($dotR * 2))

    if ($size -ge 32) {
        $slotR = [float][Math]::Max(1.4, $size * 0.038)
        $slotY = [float]($size * 0.81)
        $slotColors = @(
            [System.Drawing.Color]::FromArgb(220, 63, 185, 80),
            [System.Drawing.Color]::FromArgb(220, 88, 166, 255),
            [System.Drawing.Color]::FromArgb(220, 188, 140, 255)
        )
        for ($i = 0; $i -lt 3; $i++) {
            $cx = [float]($size * (0.38 + $i * 0.12))
            $sb = New-Object System.Drawing.SolidBrush($slotColors[$i])
            $g.FillEllipse($sb, [float]($cx - $slotR), [float]($slotY - $slotR), [float]($slotR * 2), [float]($slotR * 2))
            $sb.Dispose()
        }
    }

    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()
    $ms.Dispose(); $dotBrush.Dispose(); $pulsePen.Dispose(); $pulseBrush.Dispose()
    $glowBrush.Dispose(); $rimPen.Dispose(); $bgBrush.Dispose(); $bgPath.Dispose()
    $g.Dispose(); $bmp.Dispose()
    return ,$bytes
}

$sizes = @(16, 32, 48, 64, 128, 256)
$pngs = New-Object System.Collections.ArrayList
foreach ($s in $sizes) { [void]$pngs.Add((Render-IconPng $s)) }

$fs = [System.IO.File]::Open($outIco, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([uint16]0)
$bw.Write([uint16]1)
$bw.Write([uint16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $dim = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $data = $pngs[$i]
    $bw.Write($dim)
    $bw.Write($dim)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]$data.Length)
    $bw.Write([uint32]$offset)
    $offset += $data.Length
}
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $bw.Write([byte[]]$pngs[$i])
}
$bw.Close(); $fs.Close()
Write-Host "Generated $outIco ($((Get-Item $outIco).Length) bytes)"
