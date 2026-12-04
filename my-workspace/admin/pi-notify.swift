// Pi Admin 通知助手：原生 Swift，底层用 NSUserNotification（osascript 同款，能弹横幅），
// 图标由本 app bundle 的 PiAdminIcon.icns 决定。
// 用法：pi-notify <标题> <正文> <1|0 是否响铃> [payload JSON] [服务端 base URL] [Pi Admin.app 路径]
// payload 里可带 target（会话文件 / 群聊 groupId+chatId），点击通知时回传服务端并唤起 Pi Admin。
import Foundation
import AppKit

let args = CommandLine.arguments
guard args.count >= 3 else { exit(1) }
let title = args[1]
let body = args[2]
let sound = args.count >= 4 && args[3] == "1"
let payload = args.count >= 5 ? args[4] : "{}"
let base = args.count >= 6 ? args[5] : "http://127.0.0.1:8787"
let appPath = args.count >= 7 ? args[6] : (NSHomeDirectory() + "/Applications/Pi Admin.app")

final class NotifyDelegate: NSObject, NSUserNotificationCenterDelegate {
    let payload: String
    let base: String
    let appPath: String

    init(payload: String, base: String, appPath: String) {
        self.payload = payload
        self.base = base
        self.appPath = appPath
    }

    func userNotificationCenter(_ center: NSUserNotificationCenter, didActivate notification: NSUserNotification) {
        let urlString = base.trimmingCharacters(in: .whitespacesAndNewlines) + "/api/native-notify/click"
        guard let url = URL(string: urlString) else { exit(0) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data(payload.utf8)
        let task = URLSession.shared.dataTask(with: request) { _, _, _ in
            DispatchQueue.main.async {
                // 服务端收到点击后会把目标会话暂存；再唤起 app，页面加载时即可直接打开。
                if FileManager.default.fileExists(atPath: self.appPath) {
                    NSWorkspace.shared.open(URL(fileURLWithPath: self.appPath))
                }
                exit(0)
            }
        }
        task.resume()
    }
}

let delegate = NotifyDelegate(payload: payload, base: base, appPath: appPath)
NSUserNotificationCenter.default.delegate = delegate

let notification = NSUserNotification()
notification.title = title
notification.informativeText = body
notification.identifier = "pi-notify-\(Date().timeIntervalSince1970)-\(UUID().uuidString)"
notification.userInfo = ["piPayload": payload]
if sound {
    notification.soundName = NSUserNotificationDefaultSoundName
}
NSUserNotificationCenter.default.deliver(notification)

// deliver 后必须让 run loop 继续跑：既要等系统接管投递，也要留着 delegate 接点击（最长 30 分钟）。
// 直接 exit 会导致通知被丢弃，或点击后无处回调。
DispatchQueue.main.asyncAfter(deadline: .now() + 1800) {
    exit(0)
}
dispatchMain()
