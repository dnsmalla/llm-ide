import SwiftUI
import SharedProtocol

/// Shown on the Talk tab until the Talk server is paired. The pairing is the desktop's own QR flow, saved beside
/// the desktop's keys and paired over the Talk connection (`connect` exchanges the PIN for a token).
struct TalkPairingView: View {
    let talk: TalkService
    @ObservedObject private var connection: ConnectionService
    @State private var showScanner = false
    @State private var scanNotice: String?

    init(talk: TalkService) {
        self.talk = talk
        _connection = ObservedObject(wrappedValue: talk.connection)
    }

    private var isConnecting: Bool { connection.connectionStatus == .connecting }

    var body: some View {
        VStack(spacing: DesignSystem.Spacing.lg) {
            Image(systemName: "waveform")
                .font(.largeTitle)
                .foregroundColor(DesignSystem.Colors.primary)
            Text("Pair your Talk server")
                .font(DesignSystem.Typography.titleFont.weight(.bold))
                .foregroundColor(DesignSystem.Colors.textPrimary)
                .multilineTextAlignment(.center)
            Text("On your computer, open Settings → Phone and browser and scan the QR code shown there (on an SSH server, turn on Phone Talk over Tailscale first). One scan pairs Talk and the Work tab.")
                .font(DesignSystem.Typography.bodyFont)
                .foregroundColor(DesignSystem.Colors.textSecondary)
                .multilineTextAlignment(.center)
            if let message = scanNotice ?? connection.errorMessage {
                Text(message)
                    .font(DesignSystem.Typography.captionFont)
                    .foregroundColor(DesignSystem.Colors.danger)
                    .multilineTextAlignment(.center)
                    .accessibilityLabel("Error: \(message)")
            }
            Button {
                showScanner = true
            } label: {
                Label(isConnecting ? "Pairing…" : "Scan QR code", systemImage: "qrcode.viewfinder")
                    .font(DesignSystem.Typography.bodyFont.weight(.semibold))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 12)
            }
            .buttonStyle(.borderedProminent)
            .disabled(isConnecting)
        }
        .padding(DesignSystem.Layout.marginMobile)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DesignSystem.Colors.background)
        .onChange(of: connection.connectionStatus) { status in
            if status == .disconnected { dropUnfinishedPairing() }
        }
        .onChange(of: connection.errorMessage) { message in
            if message != nil { dropUnfinishedPairing() }
        }
        .sheet(isPresented: $showScanner) {
            QRScannerSheet { scan in
                guard let info = scan.desktop else {
                    scanNotice = "That is not the Talk pairing code. Scan the QR code shown after Phone Talk over Tailscale is turned on."
                    return
                }
                scanNotice = nil
                talk.store.save(ip: info.ip, pin: info.pin, hostApiOffer: info.hostApiOffer, source: .qrScan, addresses: info.addresses)
                talk.connection.connect(ip: info.ip, pin: info.pin)
            }
        }
    }

    /// A pairing that ends without a token must not leave its IP and PIN saved. A connect in progress is left alone.
    private func dropUnfinishedPairing() {
        guard talk.store.hostApiToken.isEmpty, connection.connectionStatus != .connecting else { return }
        talk.store.clear()
    }
}
