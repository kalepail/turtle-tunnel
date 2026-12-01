import Foundation
import GameController

// =============================================================================
// NATIVE MFI / DUALSENSE / XBOX / BACKBONE GAME CONTROLLER SUPPORT
// =============================================================================

public final class GamepadController {
    public var left: Bool = false
    public var right: Bool = false
    public var up: Bool = false
    public var down: Bool = false

    public var onStartOrRestart: (() -> Void)?
    public var onTogglePause: (() -> Void)?
    public var onCyclePhosphor: (() -> Void)?
    public var onCycleSeed: (() -> Void)?
    public var onToggleSfx: (() -> Void)?
    public var onManualInput: (() -> Void)?

    private var observers: [NSObjectProtocol] = []
    private let deadzone: Float = 0.24

    public init() {
        let nc = NotificationCenter.default
        observers.append(
            nc.addObserver(forName: .GCControllerDidConnect, object: nil, queue: .main) { [weak self] note in
                if let controller = note.object as? GCController {
                    self?.bind(controller)
                }
            }
        )
        observers.append(
            nc.addObserver(forName: .GCControllerDidDisconnect, object: nil, queue: .main) { [weak self] _ in
                self?.clearDirections()
            }
        )
        for controller in GCController.controllers() {
            bind(controller)
        }
    }

    deinit {
        for obs in observers {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    public func clearDirections() {
        left = false
        right = false
        up = false
        down = false
    }

    private func bind(_ controller: GCController) {
        guard let gp = controller.extendedGamepad else { return }
        let updateAxes: () -> Void = { [weak self, weak gp] in
            guard let self, let gp else { return }
            let dx = gp.leftThumbstick.xAxis.value
            let dy = gp.leftThumbstick.yAxis.value
            let dpad = gp.dpad
            self.left = dpad.left.isPressed || dx < -self.deadzone
            self.right = dpad.right.isPressed || dx > self.deadzone
            self.up = dpad.up.isPressed || dy > self.deadzone
            self.down = dpad.down.isPressed || dy < -self.deadzone
            if self.left || self.right || self.up || self.down {
                self.onManualInput?()
            }
        }
        gp.dpad.valueChangedHandler = { _, _, _ in updateAxes() }
        gp.leftThumbstick.valueChangedHandler = { _, _, _ in updateAxes() }

        gp.buttonA.pressedChangedHandler = { [weak self] _, _, pressed in
            if pressed { self?.onStartOrRestart?() }
        }
        gp.buttonMenu.pressedChangedHandler = { [weak self] _, _, pressed in
            if pressed { self?.onTogglePause?() }
        }
        gp.leftShoulder.pressedChangedHandler = { [weak self] _, _, pressed in
            if pressed { self?.onCyclePhosphor?() }
        }
        gp.rightShoulder.pressedChangedHandler = { [weak self] _, _, pressed in
            if pressed { self?.onCycleSeed?() }
        }
        gp.buttonY.pressedChangedHandler = { [weak self] _, _, pressed in
            if pressed { self?.onToggleSfx?() }
        }
    }
}
