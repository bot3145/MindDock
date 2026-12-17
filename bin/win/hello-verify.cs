// MindDock 知坞 — Windows Hello 本机验证助手（UserConsentVerifier：指纹 / 人脸 / PIN）。
// 用法：
//   minddock-hello-verify.exe --check     只查询 Windows Hello 是否可用（不弹窗），输出 AVAIL=<状态>
//   minddock-hello-verify.exe [提示语]    弹出 Windows Hello 验证，输出 RESULT=<结果>，验证通过退出码 0
// 编译（Windows SDK + .NET Framework 4.x csc）：
//   csc /target:exe /optimize+ /out:minddock-hello-verify.exe ^
//     /reference:"C:\Program Files (x86)\Windows Kits\10\UnionMetadata\10.0.26100.0\Windows.winmd" ^
//     /reference:"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.WindowsRuntime.dll" ^
//     /reference:"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.dll" ^
//     /reference:"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\System.Runtime.InteropServices.WindowsRuntime.dll" ^
//     hello-verify.cs
using System;
using System.Threading.Tasks;
using Windows.Security.Credentials.UI;

class Program {
    static int Main(string[] args) {
        try {
            if (args.Length > 0 && args[0] == "--check") {
                var avail = UserConsentVerifier.CheckAvailabilityAsync().AsTask().GetAwaiter().GetResult();
                Console.WriteLine("AVAIL=" + avail);
                return 0;
            }
            string message = args.Length > 0 ? args[0] : "验证身份以解锁 MindDock 保险库";
            var task = UserConsentVerifier.RequestVerificationAsync(message).AsTask();
            if (!task.Wait(120000)) { Console.WriteLine("RESULT=Timeout"); return 2; }
            var res = task.Result;
            Console.WriteLine("RESULT=" + res);
            return res == UserConsentVerificationResult.Verified ? 0 : 1;
        } catch (Exception e) {
            Console.WriteLine("ERROR=" + e.GetType().Name + ": " + e.Message);
            return 9;
        }
    }
}
