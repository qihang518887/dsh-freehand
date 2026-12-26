# Run once with Windows PowerShell -NoProfile -NonInteractive -File.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$paths = [Collections.Generic.List[string]]::new()
$errors = [Collections.Generic.List[string]]::new()
try {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class NtfsBash {
    [StructLayout(LayoutKind.Sequential)]
    struct MftEnumData { public ulong Start; public long LowUsn, HighUsn; }

    [StructLayout(LayoutKind.Sequential, Size = 24)]
    struct FileIdDescriptor { public int Size, Type; public ulong Id; }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string name, uint access, int share,
        IntPtr security, int creation, int flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle volume, int code, ref MftEnumData data,
        int size, [Out] byte[] buffer, int capacity, out int count, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern SafeFileHandle OpenFileById(SafeFileHandle volume, ref FileIdDescriptor id,
        int access, int share, IntPtr security, int flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, int size, int flags);

    // Resolve only matching parents. No directory index or candidate file handles.
    static string ParentPath(SafeFileHandle volume, ulong parent) {
        var id = new FileIdDescriptor { Size = 24, Id = parent };
        // FILE_FLAG_BACKUP_SEMANTICS permits directory handles; request no data access.
        using (var dir = OpenFileById(volume, ref id, 0, 7, IntPtr.Zero, 0x02000000)) {
            if (dir.IsInvalid) throw new Win32Exception();
            var path = new StringBuilder(32768);
            uint n = GetFinalPathNameByHandle(dir, path, path.Capacity, 0);
            if (n == 0) throw new Win32Exception();
            if (n >= path.Capacity) throw new PathTooLongException();
            return path.ToString().Substring(4).TrimEnd('\\'); // strip extended DOS prefix
        }
    }

    public static void Scan(string drive, List<string> paths, List<string> errors) {
        const int FSCTL_ENUM_USN_DATA = 0x900b3, ERROR_HANDLE_EOF = 38;
        using (var volume = CreateFile(@"\\.\" + drive, 0x80000000, 7, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            if (volume.IsInvalid) throw new Win32Exception();
            var data = new MftEnumData { HighUsn = long.MaxValue };
            var b = new byte[1024 * 1024];
            int count;
            while (DeviceIoControl(volume, FSCTL_ENUM_USN_DATA, ref data, 24, b, b.Length, out count, IntPtr.Zero)) {
                if (count < 8 || BitConverter.ToUInt64(b, 0) <= data.Start)
                    throw new InvalidDataException("Invalid MFT cursor");
                data.Start = BitConverter.ToUInt64(b, 0);
                for (int p = 8; p < count;) {
                    // NTFS MFT_ENUM_DATA_V0 returns variable-length USN_RECORD_V2 entries.
                    if (count - p < 60 || BitConverter.ToUInt16(b, p + 4) != 2)
                        throw new InvalidDataException("Expected USN_RECORD_V2");
                    int size = BitConverter.ToInt32(b, p);
                    int len = BitConverter.ToUInt16(b, p + 56), off = BitConverter.ToUInt16(b, p + 58);
                    if (size > count - p || off < 60 || off + len > size)
                        throw new InvalidDataException("Invalid USN record length");
                    if (len == 16 && (b[p + 52] & 0x10) == 0) {
                        string name = Encoding.Unicode.GetString(b, p + off, len);
                        if (name.Equals("bash.exe", StringComparison.OrdinalIgnoreCase)) {
                            try { paths.Add(ParentPath(volume, BitConverter.ToUInt64(b, p + 16)) + "\\" + name); }
                            catch (Win32Exception e) { errors.Add(drive + " bash.exe parent: " + e.Message); }
                        }
                    }
                    p += size;
                }
            }
            int error = Marshal.GetLastWin32Error();
            if (error != ERROR_HANDLE_EOF) throw new Win32Exception(error);
        }
    }
}
'@
    foreach ($drive in [IO.DriveInfo]::GetDrives()) {
        try {
            if ($drive.DriveType -eq 'Fixed' -and $drive.DriveFormat -eq 'NTFS') {
                [NtfsBash]::Scan($drive.Name.TrimEnd('\'), $paths, $errors)
            }
        } catch {
            $errors.Add($drive.Name + ' NTFS: ' + $_.Exception.GetBaseException().Message)
        }
    }
} catch {
    $errors.Add($_.Exception.GetBaseException().Message)
}
[Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{ paths = $paths.ToArray(); errors = $errors.ToArray() }))
