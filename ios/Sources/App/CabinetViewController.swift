import Combine
import MetalKit
import UIKit

// =============================================================================
// FULL-SURFACE COALESCED MULTI-TOUCH STAGE VIEW + NATIVE CRT ARCADE CABINET
// Renders outer bezel hardware chrome strictly outside #crtScreen while keeping
// all in-screen CRT content, modals, and prompts on the Metal ASCII canvas.
// =============================================================================

final class TouchStageView: UIView {
    weak var coordinator: GameCoordinator?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = true
        isExclusiveTouch = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    /// Route every non-UIControl touch directly to TouchStageView (which has
    /// isMultipleTouchEnabled = true) so multi-touch two-thumb relay works across
    /// 100% of the CRT glass, Touch Deck, housing, and side rails!
    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        var cur: UIView? = hit
        while let v = cur {
            if v is UIControl { return hit }
            if v === self { break }
            cur = v.superview
        }
        return self
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        coordinator?.handleTouchesBegan(touches, in: self)
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        coordinator?.handleTouchesMoved(touches, with: event, in: self)
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        coordinator?.handleTouchesEnded(touches, cancelled: false, in: self)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        coordinator?.handleTouchesEnded(touches, cancelled: true, in: self)
    }
}

final class HitSlopButton: UIButton {
    var hitSlop = UIEdgeInsets(top: -10, left: -6, bottom: -10, right: -6)

    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        bounds.inset(by: hitSlop).contains(point)
    }
}

public final class CabinetViewController: UIViewController {
    private let coordinator: GameCoordinator
    private var cancellables: Set<AnyCancellable> = []
    private var isInActiveFlight: Bool = false
    private var lastDrawableSize: CGSize = .zero
    private var lastDeckAlpha: CGFloat = 0
    private var lastDeckAnchor: CGPoint = CGPoint(x: CGFloat.nan, y: CGFloat.nan)
    private var lastDeckPuck: CGPoint = CGPoint(x: CGFloat.nan, y: CGFloat.nan)

    private let stageView = TouchStageView()
    private let housingView = UIView()
    private let topBarView = UIView()
    private let topBarHairline = UIView()
    private let brandBadge = UILabel()
    private let brandTitle = UILabel()
    private let seedLabel = UILabel()
    private let powerLed = UIView()
    private let quickPauseBtn = HitSlopButton(type: .system)
    private let sysBtn = HitSlopButton(type: .system)

    private let wellView = UIView()
    private let crtScreenView = UIView()
    private let mtkView = MTKView()

    private let touchDeckView = UIView()
    private let deckDotsLayer = CALayer()
    private let deckGlowLayer = CAGradientLayer()
    private let touchDeckHairline = UIView()
    private let touchDeckHint = UILabel()
    private let deckLineLayer = CAShapeLayer()
    private let deckAnchorView = UIView()
    private let deckPuckView = UIView()

    // Accessibility probe label for automated UI/performance tests
    private let stateProbeLabel = UILabel()

    public init(coordinator: GameCoordinator) {
        self.coordinator = coordinator
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    public override var prefersStatusBarHidden: Bool { true }
    public override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge {
        isInActiveFlight ? .all : []
    }
    public override var canBecomeFirstResponder: Bool { true }

    public override func loadView() {
        view = CabinetRootView()
    }

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 4.0 / 255.0, green: 7.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        setupHierarchy()
        bindCoordinator()
        coordinator.attachMetalView(mtkView)
        if #available(iOS 27.1, *) {
            // Trigger initial UIView.updateConstraints() so UIKit tracks reservedRegions(.occlusion/.division)
            view.setNeedsUpdateConstraints()
        }
        becomeFirstResponder()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
    }

    public override func viewSafeAreaInsetsDidChange() {
        super.viewSafeAreaInsetsDidChange()
        layoutCabinet()
    }

    public override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
        super.viewWillTransition(to: size, with: coordinator)
        coordinator.animate(alongsideTransition: { _ in
            self.view.setNeedsLayout()
            self.view.layoutIfNeeded()
        })
    }

    public override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        layoutCabinet()
    }

    // MARK: - Hardware Keyboard Support (iPad Magic Keyboard / External Keyboards)

    public override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        guard !coordinator.chrome.pendingHighScore else {
            super.pressesBegan(presses, with: event)
            return
        }
        var handled = false
        for press in presses {
            guard let key = press.key else { continue }
            if coordinator.chrome.settingsOpen {
                if key.keyCode == .keyboardEscape || key.keyCode == .keyboardP {
                    coordinator.closeSettings()
                    handled = true
                }
                continue
            }
            switch key.keyCode {
            case .keyboardLeftArrow, .keyboardA:
                coordinator.keyLeft = true
                if coordinator.chrome.autoPlayEnabled { coordinator.toggleAutoPlay() }
                handled = true
            case .keyboardRightArrow, .keyboardD:
                coordinator.keyRight = true
                if coordinator.chrome.autoPlayEnabled { coordinator.toggleAutoPlay() }
                handled = true
            case .keyboardUpArrow, .keyboardW:
                coordinator.keyUp = true
                if coordinator.chrome.autoPlayEnabled { coordinator.toggleAutoPlay() }
                handled = true
            case .keyboardDownArrow, .keyboardS:
                coordinator.keyDown = true
                if coordinator.chrome.autoPlayEnabled { coordinator.toggleAutoPlay() }
                handled = true
            case .keyboardSpacebar:
                coordinator.handleSpaceKey(); handled = true
            case .keyboardReturnOrEnter:
                coordinator.startOrRestart(fromTouch: false); handled = true
            case .keyboardP, .keyboardEscape:
                coordinator.togglePause(); handled = true
            case .keyboardN:
                coordinator.cycleSeed(); handled = true
            case .keyboardB:
                coordinator.toggleAutoPlay(); handled = true
            case .keyboardC:
                coordinator.cyclePhosphor(); handled = true
            case .keyboardM:
                coordinator.toggleSfx(); handled = true
            case .keyboardH:
                coordinator.toggleVictoryPlaque(); handled = true
            default:
                break
            }
        }
        if !handled { super.pressesBegan(presses, with: event) }
    }

    public override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        for press in presses {
            guard let key = press.key else { continue }
            switch key.keyCode {
            case .keyboardLeftArrow, .keyboardA: coordinator.keyLeft = false
            case .keyboardRightArrow, .keyboardD: coordinator.keyRight = false
            case .keyboardUpArrow, .keyboardW: coordinator.keyUp = false
            case .keyboardDownArrow, .keyboardS: coordinator.keyDown = false
            default: break
            }
        }
        super.pressesEnded(presses, with: event)
    }

    // MARK: - View Setup

    private func setupHierarchy() {
        stageView.coordinator = coordinator
        stageView.backgroundColor = .clear
        stageView.accessibilityIdentifier = "cabinetStage"
        view.addSubview(stageView)

        // Frameless, edge-to-edge full-bleed cabinet surface (no floating outer box or dead borders)
        housingView.backgroundColor = .clear
        housingView.layer.cornerRadius = 0
        housingView.layer.borderWidth = 0
        housingView.layer.shadowOpacity = 0
        housingView.isMultipleTouchEnabled = true
        housingView.isUserInteractionEnabled = true
        stageView.addSubview(housingView)

        topBarView.backgroundColor = UIColor(red: 11.0 / 255.0, green: 14.0 / 255.0, blue: 17.0 / 255.0, alpha: 0.96)
        topBarView.isMultipleTouchEnabled = true
        housingView.addSubview(topBarView)

        topBarHairline.backgroundColor = UIColor.white.withAlphaComponent(0.08)
        topBarHairline.isUserInteractionEnabled = false
        topBarView.addSubview(topBarHairline)

        brandBadge.text = "TT-84"
        brandBadge.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .bold)
        brandBadge.textAlignment = .center
        brandBadge.backgroundColor = UIColor(red: 0.06, green: 0.075, blue: 0.095, alpha: 1.0)
        brandBadge.layer.cornerRadius = 4
        brandBadge.layer.borderWidth = 1
        brandBadge.layer.borderColor = UIColor(red: 0.22, green: 0.25, blue: 0.29, alpha: 1.0).cgColor
        brandBadge.clipsToBounds = true
        topBarView.addSubview(brandBadge)

        brandTitle.text = "TERRAPIN TUNNEL"
        brandTitle.font = UIFont.monospacedSystemFont(ofSize: 12, weight: .bold)
        brandTitle.textColor = UIColor(red: 0.72, green: 0.76, blue: 0.80, alpha: 1.0)
        topBarView.addSubview(brandTitle)

        seedLabel.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .semibold)
        seedLabel.textColor = UIColor(red: 0.58, green: 0.62, blue: 0.66, alpha: 1.0)
        seedLabel.textAlignment = .right
        topBarView.addSubview(seedLabel)

        powerLed.layer.cornerRadius = 3.5
        topBarView.addSubview(powerLed)

        configureQuickButton(quickPauseBtn, title: "||", identifier: "btnQuickPause")
        quickPauseBtn.addTarget(self, action: #selector(handleQuickPause), for: .touchUpInside)
        topBarView.addSubview(quickPauseBtn)

        configureQuickButton(sysBtn, title: "SYS", identifier: "btnSettings")
        sysBtn.addTarget(self, action: #selector(handleOpenSettings), for: .touchUpInside)
        topBarView.addSubview(sysBtn)

        wellView.backgroundColor = UIColor(red: 4.0 / 255.0, green: 7.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        wellView.layer.cornerRadius = 0
        wellView.layer.borderWidth = 0
        wellView.isUserInteractionEnabled = false
        housingView.addSubview(wellView)

        // Avoid offscreen rounded-corner clipping over the live MTKView (zero extra compositor pass)
        crtScreenView.backgroundColor = UIColor(red: 4.0 / 255.0, green: 7.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        crtScreenView.layer.cornerRadius = 0
        crtScreenView.clipsToBounds = false
        crtScreenView.isUserInteractionEnabled = false
        wellView.addSubview(crtScreenView)

        mtkView.isUserInteractionEnabled = false
        mtkView.accessibilityIdentifier = "crtCanvas"
        crtScreenView.addSubview(mtkView)

        touchDeckView.backgroundColor = UIColor(red: 12.0 / 255.0, green: 16.0 / 255.0, blue: 21.0 / 255.0, alpha: 1.0)
        touchDeckView.layer.cornerRadius = 0
        touchDeckView.layer.borderWidth = 0
        touchDeckView.clipsToBounds = true
        touchDeckView.isUserInteractionEnabled = false
        touchDeckView.accessibilityIdentifier = "touchDeck"
        housingView.addSubview(touchDeckView)

        deckDotsLayer.backgroundColor = UIColor(patternImage: Self.makeDeckDotTile()).cgColor
        touchDeckView.layer.addSublayer(deckDotsLayer)

        deckGlowLayer.type = .radial
        deckGlowLayer.startPoint = CGPoint(x: 0.5, y: 0.42)
        deckGlowLayer.endPoint = CGPoint(x: 1.0, y: 1.12)
        touchDeckView.layer.addSublayer(deckGlowLayer)

        touchDeckHairline.backgroundColor = UIColor.white.withAlphaComponent(0.08)
        touchDeckHairline.isUserInteractionEnabled = false
        touchDeckView.addSubview(touchDeckHairline)

        touchDeckHint.text = "DRAG TO STEER"
        touchDeckHint.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
        touchDeckHint.textColor = UIColor(red: 0.71, green: 0.78, blue: 0.74, alpha: 0.5)
        touchDeckHint.textAlignment = .center
        touchDeckView.addSubview(touchDeckHint)

        deckLineLayer.fillColor = nil
        deckLineLayer.lineWidth = 1.5
        deckLineLayer.lineDashPattern = [3, 4]
        deckLineLayer.opacity = 0
        touchDeckView.layer.addSublayer(deckLineLayer)

        deckAnchorView.frame = CGRect(x: -100, y: -100, width: 12, height: 12)
        deckAnchorView.layer.cornerRadius = 6
        deckAnchorView.layer.borderWidth = 1
        deckAnchorView.alpha = 0
        touchDeckView.addSubview(deckAnchorView)

        deckPuckView.frame = CGRect(x: -100, y: -100, width: 44, height: 44)
        deckPuckView.layer.cornerRadius = 22
        deckPuckView.layer.borderWidth = 1.5
        deckPuckView.layer.shadowOpacity = 0.14
        deckPuckView.layer.shadowRadius = 7
        deckPuckView.layer.shadowOffset = .zero
        deckPuckView.layer.shadowPath = UIBezierPath(ovalIn: deckPuckView.bounds).cgPath
        deckPuckView.alpha = 0
        touchDeckView.addSubview(deckPuckView)

        stateProbeLabel.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        stateProbeLabel.alpha = 0.01
        stateProbeLabel.isUserInteractionEnabled = false
        stateProbeLabel.accessibilityIdentifier = "stateProbe"
        view.addSubview(stateProbeLabel)
    }

    private static func makeDeckDotTile() -> UIImage {
        let size = CGSize(width: 16, height: 16)
        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        return UIGraphicsImageRenderer(size: size, format: format).image { ctx in
            UIColor.white.withAlphaComponent(0.065).setFill()
            ctx.cgContext.fillEllipse(in: CGRect(x: 7, y: 7, width: 2, height: 2))
        }
    }

    private func configureQuickButton(_ btn: UIButton, title: String, identifier: String) {
        btn.accessibilityIdentifier = identifier
        btn.setTitle(title, for: .normal)
        btn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
        btn.setTitleColor(UIColor(red: 0.78, green: 0.83, blue: 0.87, alpha: 1.0), for: .normal)
        btn.backgroundColor = UIColor(red: 0.13, green: 0.15, blue: 0.18, alpha: 1.0)
        btn.layer.cornerRadius = 8
        btn.layer.borderWidth = 1
        btn.layer.borderColor = UIColor(red: 0.24, green: 0.27, blue: 0.31, alpha: 1.0).cgColor
    }

    private func bindCoordinator() {
        coordinator.onActiveFlightChanged = { [weak self] active in
            guard let self else { return }
            if self.isInActiveFlight != active {
                self.isInActiveFlight = active
                self.setNeedsUpdateOfScreenEdgesDeferringSystemGestures()
            }
        }

        coordinator.onDeckPuckUpdate = { [weak self] alpha, anchor, puck in
            guard let self else { return }
            if alpha <= 0.001 {
                guard self.lastDeckAlpha > 0.001 else { return }
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                self.deckAnchorView.alpha = 0
                self.deckPuckView.alpha = 0
                self.deckLineLayer.opacity = 0
                CATransaction.commit()
                self.lastDeckAlpha = 0
                self.lastDeckAnchor = CGPoint(x: CGFloat.nan, y: CGFloat.nan)
                self.lastDeckPuck = CGPoint(x: CGFloat.nan, y: CGFloat.nan)
                return
            }

            let moved = (anchor != self.lastDeckAnchor || puck != self.lastDeckPuck)
            let alphaChanged = abs(alpha - self.lastDeckAlpha) > 0.004
            guard moved || alphaChanged else { return }

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            if moved {
                self.deckAnchorView.center = anchor
                self.deckPuckView.center = puck
                if hypot(puck.x - anchor.x, puck.y - anchor.y) > 1.0 {
                    let path = CGMutablePath()
                    path.move(to: anchor)
                    path.addLine(to: puck)
                    self.deckLineLayer.path = path
                } else {
                    self.deckLineLayer.path = nil
                }
                self.lastDeckAnchor = anchor
                self.lastDeckPuck = puck
            }
            self.deckAnchorView.alpha = 0.45 * alpha
            self.deckPuckView.alpha = 0.85 * alpha
            self.deckLineLayer.opacity = Float(0.42 * alpha)
            self.lastDeckAlpha = alpha
            CATransaction.commit()
        }

        coordinator.onProbeUpdate = { [weak self] summary in
            guard let self else { return }
            self.stateProbeLabel.accessibilityLabel = summary
            self.stateProbeLabel.text = summary
        }

        coordinator.onInitialsDismissed = { [weak self] in
            self?.becomeFirstResponder()
        }

        coordinator.$chrome
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in
                self?.applyChrome(state)
            }
            .store(in: &cancellables)
    }

    private func applyChrome(_ s: CabinetChromeState) {
        let p = s.palette
        let accent = UIColor(red: CGFloat(p.accent.r), green: CGFloat(p.accent.g), blue: CGFloat(p.accent.b), alpha: 1.0)
        let crtBg = UIColor(red: CGFloat(p.bg.r), green: CGFloat(p.bg.g), blue: CGFloat(p.bg.b), alpha: 1.0)

        brandBadge.textColor = accent
        powerLed.backgroundColor = accent
        powerLed.layer.shadowColor = accent.cgColor
        powerLed.layer.shadowOpacity = 0.9
        powerLed.layer.shadowRadius = 6
        powerLed.layer.shadowOffset = .zero
        view.backgroundColor = crtBg
        wellView.backgroundColor = crtBg
        crtScreenView.backgroundColor = crtBg
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        deckGlowLayer.colors = [
            accent.withAlphaComponent(0.055).cgColor,
            UIColor.clear.cgColor,
        ]
        deckLineLayer.strokeColor = accent.cgColor
        deckAnchorView.layer.borderColor = accent.cgColor
        deckPuckView.layer.borderColor = accent.cgColor
        deckPuckView.layer.shadowColor = accent.cgColor
        CATransaction.commit()

        let compact = (s.layoutMode == .portrait || s.layoutMode == .landscape)
        let usesNotchEars = (s.layoutMode == .portrait && view.safeAreaInsets.top >= 44)
        seedLabel.text = usesNotchEars ? s.shortSeedTag : (compact ? "S:\(s.shortSeedTag)" : "SEED: \(s.activeSeed)")
        brandTitle.isHidden = compact

        quickPauseBtn.setTitle(s.gameState == .paused ? ">" : "||", for: .normal)
        quickPauseBtn.setTitleColor(s.gameState == .paused ? accent : UIColor(red: 0.78, green: 0.83, blue: 0.87, alpha: 1.0), for: .normal)
        touchDeckHint.alpha = (s.gameState == .playing || s.gameState == .freeSky) ? 0.22 : 0.52
    }

    // MARK: - Unified Frameless, Edgeless Adaptive Layout (Phones, Tablets & iPhone Duo)

    private struct DisplayRegions {
        let occlusions: [CGRect]
        let activeDivision: CGRect?
    }

    private func resolveDisplayRegions(bounds: CGRect, safe: UIEdgeInsets) -> DisplayRegions {
        var occlusions: [CGRect] = []
        var activeDivision: CGRect? = nil

        if #available(iOS 27.1, *) {
            occlusions = view.reservedRegions(kind: .occlusion)
                .filter(\.isActive)
                .map(\.frame)
                .filter { $0.width > 1 && $0.height > 1 }
            activeDivision = view.reservedRegions(kind: .division)
                .first(where: \.isActive)?
                .frame
        }

        // Fallback landscape side-notch occlusion inference on iOS 17–26 (portrait/tablet already honor safe.top).
        if occlusions.isEmpty, bounds.width > bounds.height {
            let w = bounds.width
            let h = bounds.height
            if safe.left >= 40 {
                occlusions.append(CGRect(x: 0, y: (h - 166) * 0.5, width: safe.left, height: 166))
            }
            if safe.right >= 40 {
                occlusions.append(CGRect(x: w - safe.right, y: (h - 166) * 0.5, width: safe.right, height: 166))
            }
        }

        return DisplayRegions(occlusions: occlusions, activeDivision: activeDivision)
    }

    private func layoutCabinet() {
        let safe = view.safeAreaInsets
        let fullBounds = view.bounds
        let W = Double(fullBounds.width)
        let H = Double(fullBounds.height)
        guard W > 100, H > 100 else { return }

        stageView.frame = fullBounds
        housingView.frame = fullBounds

        let regions = resolveDisplayRegions(bounds: fullBounds, safe: safe)
        let safeTop = Double(safe.top)
        let safeBottom = Double(safe.bottom)
        let hairlineH: Double = 1.0 / Double(max(1.0, view.window?.screen.scale ?? UIScreen.main.scale))

        // Active fold layout (iPhone Duo Tabletop / Book pose via UIView.ReservedRegion.Kind.division).
        // Split across both panes when both have playable room; otherwise fall back cleanly to flat layout.
        if let div = regions.activeDivision, CabinetLayoutMath.hasValidFoldSplit(division: div, width: W, height: H, safeTop: safeTop) {
            layoutFoldedCabinet(W: W, H: H, safeTop: safeTop, safeBottom: safeBottom, hairlineH: hairlineH, division: div, occlusions: regions.occlusions)
            return
        }

        let mode = CabinetLayoutMath.classifyLayoutMode(width: W, height: H)
        let occlusions = regions.occlusions

        var cssW: Double = 320
        var cssH: Double = 400
        var showDeck = false

        if mode == .landscape {
            // Full-bleed landscape: home-indicator-safe CRT flanked by occlusion-safe control & steering rails
            var leftOcc: Double = 0
            var rightOcc: Double = 0
            for r in occlusions {
                if Double(r.midX) < W * 0.35 { leftOcc = max(leftOcc, Double(r.maxX)) }
                if Double(r.midX) > W * 0.65 { rightOcc = max(rightOcc, W - Double(r.minX)) }
            }
            let leftRailPad = max(10, leftOcc + 6)
            let rightRailPad = max(10, rightOcc + 6)
            let targetRatio = 0.605
            let topSafe = max(4, safeTop * 0.5)
            let botSafe = max(6, safeBottom)
            let availH = max(160, H - topSafe - botSafe)
            let minRailInnerW = 68.0
            let availW = max(180, W - (leftRailPad + minRailInnerW + 6) - (rightRailPad + minRailInnerW + 6))

            let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cellW = cellH * targetRatio
            cssW = max(162, floor(cellW * Double(SimConst.cols)))
            cssH = max(152, floor(cellH * Double(SimConst.rows)))

            // Keep CRT centered when symmetrical, but never crowd the left control rail past its buttons
            let minWellX = ceil(leftRailPad + minRailInnerW + 6)
            let maxWellX = floor(W - rightRailPad - minRailInnerW - 6 - cssW)
            let centeredWellX = floor((W - cssW) * 0.5)
            let wellX = max(minWellX, min(max(minWellX, maxWellX), centeredWellX))
            let wellY = floor(topSafe + (availH - cssH) * 0.5)
            wellView.frame = CGRect(x: wellX, y: wellY, width: cssW, height: cssH)
            crtScreenView.frame = wellView.bounds

            topBarView.frame = CGRect(x: 0, y: 0, width: wellX, height: H)
            topBarHairline.frame = CGRect(x: wellX - hairlineH, y: 0, width: hairlineH, height: H)

            brandBadge.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .bold)
            seedLabel.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
            quickPauseBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
            sysBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
            quickPauseBtn.layer.cornerRadius = 7
            sysBtn.layer.cornerRadius = 7

            let rx = leftRailPad
            let railW = max(44, wellX - leftRailPad - 6)
            brandBadge.frame = CGRect(x: rx + max(0, (railW - min(54, railW)) * 0.5), y: max(14, safeTop + 8), width: min(54, railW), height: 22)
            seedLabel.frame = CGRect(x: rx, y: brandBadge.frame.maxY + 6, width: railW, height: 18)
            seedLabel.textAlignment = .center
            powerLed.frame = CGRect(x: rx + (railW - 7) * 0.5, y: seedLabel.frame.maxY + 4, width: 7, height: 7)

            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -3, right: -8)
            sysBtn.hitSlop = UIEdgeInsets(top: -3, left: -8, bottom: -10, right: -8)
            let btnW = min(84, railW)
            let botPad = max(14, safeBottom + 6)
            sysBtn.frame = CGRect(x: rx + (railW - btnW) * 0.5, y: H - botPad - 40, width: btnW, height: 40)
            quickPauseBtn.frame = CGRect(x: rx + (railW - btnW) * 0.5, y: sysBtn.frame.minY - 48, width: btnW, height: 40)

            touchDeckView.isHidden = true
        } else if mode == .portrait {
            // Portrait Full-Bleed: phones (SE, Notch, Dynamic Island) + iPhone Duo Outer Portrait.
            let occResult = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneWidth: W,
                maxMinY: 96,
                baseLeftPad: 12.0,
                baseRightPad: Double(safe.right) >= 40 ? 22.0 : 12.0
            )

            let cornerMaxY = occResult.cornerMaxY
            let useNotchEars = (safeTop >= 44.0 && cornerMaxY == 0.0)
            let topBarH: Double

            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false

            if useNotchEars {
                // Form tightly around the centered Notch or Dynamic Island in the left/right ears so
                // vertical height goes directly to the CRT playfield (zero 38pt extra header row below).
                // Compact 62–66pt ear clusters clear Notch, Dynamic Island, AND 230pt Compact Live Activities.
                let isIsland = safeTop >= 54.0
                topBarH = isIsland ? 54.0 : max(44.0, safeTop - 2.0)
                let cy = isIsland ? 29.5 : 26.0
                let earPad = (W <= 380) ? 14.0 : 16.0
                let sysW = (W <= 380) ? 33.0 : 34.0
                let pauseW = (W <= 380) ? 26.0 : 28.0

                topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
                topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)

                brandBadge.font = UIFont.monospacedSystemFont(ofSize: 8.5, weight: .bold)
                seedLabel.font = UIFont.monospacedSystemFont(ofSize: 9.0, weight: .semibold)
                quickPauseBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 9.5, weight: .bold)
                sysBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 9.5, weight: .bold)
                quickPauseBtn.layer.cornerRadius = 6
                sysBtn.layer.cornerRadius = 6

                brandBadge.frame = CGRect(x: earPad, y: cy - 10, width: 38, height: 20)
                powerLed.frame = CGRect(x: Double(brandBadge.frame.maxX) + 4, y: cy - 2.5, width: 5, height: 5)
                seedLabel.frame = CGRect(x: Double(powerLed.frame.maxX) + 3, y: cy - 10, width: 22, height: 20)
                seedLabel.textAlignment = .left

                sysBtn.frame = CGRect(x: W - earPad - sysW, y: cy - 12, width: sysW, height: 24)
                quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 4 - pauseW, y: cy - 12, width: pauseW, height: 24)
                quickPauseBtn.hitSlop = UIEdgeInsets(top: -12, left: -8, bottom: -10, right: -1)
                sysBtn.hitSlop = UIEdgeInsets(top: -12, left: -1, bottom: -10, right: -10)
            } else {
                // Non-notch portrait (iPhone SE, iPhone Duo Outer corner camera, narrow windowed mode)
                let rowH = 36.0
                let topPad = max(occResult.fullWidthMaxY, safeTop > 0 ? safeTop : 4.0)
                topBarH = max(topPad + rowH, cornerMaxY > 0 ? ceil(cornerMaxY) + 2.0 : 0.0)

                topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
                topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)

                brandBadge.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .bold)
                seedLabel.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
                quickPauseBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
                sysBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
                quickPauseBtn.layer.cornerRadius = 7
                sysBtn.layer.cornerRadius = 7

                let leftClear = occResult.leftClear
                let rightClear = occResult.rightClear
                quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -2)
                sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -2, bottom: -10, right: -10)

                let cy = (cornerMaxY > topPad + rowH)
                    ? min(topBarH - 20.0, max(topPad + 18.0, topBarH * 0.5))
                    : (topPad + rowH * 0.5)
                brandBadge.frame = CGRect(x: leftClear, y: cy - 11, width: 48, height: 22)
                powerLed.frame = CGRect(x: Double(brandBadge.frame.maxX) + 7, y: cy - 3.5, width: 7, height: 7)
                sysBtn.frame = CGRect(x: W - rightClear - 46, y: cy - 15, width: 46, height: 30)
                quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 6 - 42, y: cy - 15, width: 42, height: 30)
                let seedX = Double(powerLed.frame.maxX) + 6
                seedLabel.frame = CGRect(x: seedX, y: cy - 11, width: max(36, Double(quickPauseBtn.frame.minX) - seedX - 6), height: 22)
                seedLabel.textAlignment = .left
            }

            // Full-Bleed Edge-to-Edge CRT + Sleek Full-Bleed Touch Deck (maximize vertical play area!)
            let crtTopY = topBarH
            let availW = W
            let availH = max(180, H - crtTopY)

            let baseRatio = (W <= 430) ? 0.565 : 0.585
            var targetRatio = baseRatio
            let maxDeckAboveHome = 80.0
            let minDeckAboveHome = 60.0
            let maxDeckTotal = maxDeckAboveHome + safeBottom
            let minDeckTotal = minDeckAboveHome + safeBottom

            let fullWidthCellW = availW / Double(SimConst.cols)
            var fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)

            // With 42 rows (3:4 vertical arcade proportions), tall portrait phones fill vertical
            // height cleanly down to 0.465 without excessive stretching while keeping a sleek thumb pad.
            let targetCrtH = availH - maxDeckTotal
            if targetCrtH > fullWidthCanvasH {
                let idealRatio = (fullWidthCellW * Double(SimConst.rows)) / targetCrtH
                targetRatio = max(0.465, min(baseRatio, idealRatio))
                fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
            }

            var crtAvailH = max(152, availH - safeBottom)
            if availH - fullWidthCanvasH >= 54 {
                showDeck = true
                let deckReserve = min(maxDeckTotal, max(minDeckTotal, availH - fullWidthCanvasH))
                crtAvailH = max(152, availH - deckReserve)
            } else if availH >= 420 + minDeckTotal {
                // Wide/short portrait like iPhone Duo Outer (466x678): keep a clean 60pt+ thumb pad
                // and flex slightly wider up to 0.635 so the 42-row CRT stays edge-to-edge full-width.
                showDeck = true
                crtAvailH = availH - minDeckTotal
                let wideRatio = (fullWidthCellW * Double(SimConst.rows)) / crtAvailH
                targetRatio = min(0.635, max(baseRatio, wideRatio))
            }

            let cellH = min(crtAvailH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cellW = cellH * targetRatio
            cssW = max(162, floor(cellW * Double(SimConst.cols)))
            cssH = max(152, floor(cellH * Double(SimConst.rows)))

            wellView.frame = CGRect(x: 0, y: crtTopY, width: W, height: cssH)
            crtScreenView.frame = CGRect(x: floor((W - cssW) * 0.5), y: 0, width: cssW, height: cssH)

            let deckY = crtTopY + cssH
            let deckH = max(0, H - deckY)
            if showDeck && deckH >= 48 {
                touchDeckView.isHidden = false
                touchDeckView.frame = CGRect(x: 0, y: deckY, width: W, height: deckH)
                touchDeckHairline.frame = CGRect(x: 0, y: 0, width: W, height: hairlineH)
                // Visually center label in the open thumb area above the physical home indicator pill (~16pt)
                let homePillReserve = safeBottom > 0 ? min(safeBottom, 16.0) : 0.0
                touchDeckHint.frame = CGRect(x: 0, y: 0, width: W, height: max(24, deckH - homePillReserve))
            } else {
                showDeck = false
                touchDeckView.isHidden = true
            }
        } else {
            // Wide / Tablet / iPhone Duo Inner Flat: Pure Full-Screen Frameless CRT.
            // No footer buttons and no thumb deck — all system controls live in the SYS modal,
            // giving the CRT maximal play area from the slim top bar down to the bottom edge.
            let occResult = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneWidth: W,
                maxMinY: 84,
                baseLeftPad: 14.0,
                baseRightPad: 14.0
            )
            let leftPad = occResult.leftClear
            let rightPad = occResult.rightClear
            let topPad = max(6, max(safeTop, occResult.fullWidthMaxY))
            let topRowH = 32.0
            let topBarH = max(topPad + topRowH, occResult.cornerMaxY > 0 ? ceil(occResult.cornerMaxY) + 2.0 : 0.0)
            let botPad = max(6, safeBottom)

            brandBadge.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .bold)
            seedLabel.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
            quickPauseBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 10.5, weight: .bold)
            sysBtn.titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 10.5, weight: .bold)
            quickPauseBtn.layer.cornerRadius = 7
            sysBtn.layer.cornerRadius = 7

            topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
            topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)

            let cy = topPad + topRowH * 0.5
            brandBadge.frame = CGRect(x: leftPad, y: cy - 10, width: 50, height: 20)
            brandTitle.frame = CGRect(x: Double(brandBadge.frame.maxX) + 10, y: topPad, width: 190, height: topRowH)
            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            sysBtn.frame = CGRect(x: W - rightPad - 46, y: cy - 13, width: 46, height: 26)
            quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 6 - 38, y: cy - 13, width: 38, height: 26)
            quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -2)
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -2, bottom: -10, right: -10)
            powerLed.frame = CGRect(x: Double(quickPauseBtn.frame.minX) - 14, y: cy - 3.5, width: 7, height: 7)
            let seedLeft = Double(brandTitle.frame.maxX) + 8
            seedLabel.frame = CGRect(x: seedLeft, y: topPad, width: max(80, Double(powerLed.frame.minX) - seedLeft - 8), height: topRowH)
            seedLabel.textAlignment = .right

            let availW = max(240, W)
            let availH = max(220, H - topBarH - botPad)
            var targetRatio = 0.605
            // On portrait tablets / Duo Inner, flex aspect smoothly down to 0.52 so the 42-row CRT fills ~94% of screen height
            let fullWidthCellW = availW / Double(SimConst.cols)
            let baseCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
            if availH > baseCanvasH {
                let idealRatio = (fullWidthCellW * Double(SimConst.rows)) / availH
                targetRatio = max(0.52, min(0.605, idealRatio))
            }

            let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cellW = cellH * targetRatio
            cssW = max(162, floor(cellW * Double(SimConst.cols)))
            cssH = max(152, floor(cellH * Double(SimConst.rows)))

            showDeck = false
            touchDeckView.isHidden = true
            let wellY = topBarH + floor(max(0, (availH - cssH) * 0.5))
            wellView.frame = CGRect(x: 0, y: wellY, width: W, height: cssH)
            crtScreenView.frame = CGRect(x: floor((W - cssW) * 0.5), y: 0, width: cssW, height: cssH)
        }

        finishMetalLayout(cssW: cssW, cssH: cssH, mode: mode, showDeck: showDeck)
    }

    private func layoutFoldedCabinet(
        W: Double,
        H: Double,
        safeTop: Double,
        safeBottom: Double,
        hairlineH: Double,
        division: CGRect,
        occlusions: [CGRect]
    ) {
        let isHorizontalFold = division.width > division.height
        let targetRatio = 0.605

        if isHorizontalFold {
            // Tabletop / Clamshell: Upper pane = pure unobstructed CRT, Lower pane = full Touch Deck
            let topPaneH = max(160, Double(division.minY))
            let topRowH = 34.0
            // 24pt side inset clears iPhone Duo Inner's 55pt symmetric top corners
            let occResult = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneWidth: W,
                maxMinY: max(14, safeTop) + topRowH + 8,
                baseLeftPad: 24.0,
                baseRightPad: 24.0
            )
            let leftPad = occResult.leftClear
            let rightPad = occResult.rightClear
            let topPad = max(14, max(safeTop, occResult.fullWidthMaxY))
            let topBarH = max(topPad + topRowH, occResult.cornerMaxY > 0 ? ceil(occResult.cornerMaxY) + 4.0 : 0.0)

            topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
            topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)
            let cy = topBarH - topRowH * 0.5
            brandBadge.frame = CGRect(x: leftPad, y: cy - 10, width: 50, height: 20)
            brandTitle.frame = CGRect(x: Double(brandBadge.frame.maxX) + 10, y: cy - topRowH * 0.5, width: 180, height: topRowH)
            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            sysBtn.frame = CGRect(x: W - rightPad - 46, y: cy - 13, width: 46, height: 26)
            quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 6 - 38, y: cy - 13, width: 38, height: 26)
            quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -2)
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -2, bottom: -10, right: -10)
            powerLed.frame = CGRect(x: Double(quickPauseBtn.frame.minX) - 14, y: cy - 3.5, width: 7, height: 7)
            let seedX = Double(brandTitle.frame.maxX) + 8
            seedLabel.frame = CGRect(x: seedX, y: cy - topRowH * 0.5, width: max(80, Double(powerLed.frame.minX) - seedX - 8), height: topRowH)
            seedLabel.textAlignment = .right

            let availH = max(140, topPaneH - topBarH - 4)
            let availW = max(180, W - 8)
            let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cssH = min(floor(availH), max(152, floor(cellH * Double(SimConst.rows))))
            let cssW = min(floor(availW), max(162, floor(cssH * (Double(SimConst.cols) * targetRatio / Double(SimConst.rows)))))

            wellView.frame = CGRect(x: 0, y: topBarH + floor(max(0, (availH - cssH) * 0.5)), width: W, height: cssH)
            crtScreenView.frame = CGRect(x: floor((W - cssW) * 0.5), y: 0, width: cssW, height: cssH)

            let lowerY = Double(division.maxY)
            let deckH = max(60, H - lowerY)
            let homePillReserve = safeBottom > 0 ? min(safeBottom, 16.0) : 0.0
            touchDeckView.isHidden = false
            touchDeckView.frame = CGRect(x: 0, y: lowerY, width: W, height: deckH)
            touchDeckHairline.frame = CGRect(x: 0, y: 0, width: W, height: hairlineH)
            touchDeckHint.frame = CGRect(x: 0, y: 0, width: W, height: max(24, deckH - homePillReserve))

            let modalRect = CGRect(x: 0, y: lowerY, width: W, height: max(120, H - lowerY))
            finishMetalLayout(cssW: cssW, cssH: cssH, mode: .tablet, showDeck: true, modalHostRect: modalRect)
        } else {
            // Book Pose (Vertical Fold): Left pane = full CRT, Right pane = Touch Deck + Controls
            let leftPaneW = Double(division.minX)
            let rightPaneX = Double(division.maxX)
            let rightPaneW = max(150, W - rightPaneX)

            let rowH = 38.0
            let rightOcc = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneMinX: rightPaneX,
                paneWidth: rightPaneW,
                maxMinY: max(14, safeTop) + rowH + 8,
                baseLeftPad: 12.0,
                baseRightPad: 24.0
            )
            let topPad = max(14, max(safeTop, rightOcc.fullWidthMaxY))
            let topBarH = max(topPad + rowH, rightOcc.cornerMaxY > 0 ? ceil(rightOcc.cornerMaxY) + 4.0 : 0.0)
            let rightPad = rightOcc.rightClear

            topBarView.frame = CGRect(x: rightPaneX, y: 0, width: rightPaneW, height: topBarH)
            topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: rightPaneW, height: hairlineH)
            let cy = topBarH - rowH * 0.5
            brandBadge.frame = CGRect(x: rightOcc.leftClear, y: cy - 11, width: 48, height: 22)
            powerLed.frame = CGRect(x: Double(brandBadge.frame.maxX) + 6, y: cy - 3.5, width: 7, height: 7)
            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -2)
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -2, bottom: -10, right: -10)
            sysBtn.frame = CGRect(x: rightPaneW - rightPad - 48, y: cy - 17, width: 48, height: 34)
            quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 6 - 42, y: cy - 17, width: 42, height: 34)
            let seedX = Double(powerLed.frame.maxX) + 5
            seedLabel.frame = CGRect(x: seedX, y: cy - 11, width: max(36, Double(quickPauseBtn.frame.minX) - seedX - 6), height: 22)
            seedLabel.textAlignment = .left

            let leftTopOccMaxY = occlusions
                .filter { Double($0.minX) < leftPaneW && Double($0.minY) < 64 }
                .map { Double($0.maxY) }
                .max() ?? 0.0
            let leftTopSafe = max(max(12, safeTop), leftTopOccMaxY > 0 ? ceil(leftTopOccMaxY) + 4.0 : 0.0)
            let leftBotSafe = max(12, safeBottom)
            let availW = leftPaneW - 4
            let availH = max(180, H - leftTopSafe - leftBotSafe)
            let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cellW = cellH * targetRatio
            let cssW = max(162, floor(cellW * Double(SimConst.cols)))
            let cssH = max(152, floor(cellH * Double(SimConst.rows)))

            wellView.frame = CGRect(x: 0, y: leftTopSafe + floor((availH - cssH) * 0.5), width: leftPaneW, height: cssH)
            crtScreenView.frame = CGRect(x: floor((leftPaneW - cssW) * 0.5), y: 0, width: cssW, height: cssH)

            let deckY = topBarH
            let deckH = max(60, H - deckY)
            let homePillReserve = safeBottom > 0 ? min(safeBottom, 16.0) : 0.0
            touchDeckView.isHidden = false
            touchDeckView.frame = CGRect(x: rightPaneX, y: deckY, width: rightPaneW, height: deckH)
            touchDeckHairline.frame = CGRect(x: 0, y: 0, width: rightPaneW, height: hairlineH)
            touchDeckHint.frame = CGRect(x: 0, y: 0, width: rightPaneW, height: max(24, deckH - homePillReserve))

            let modalRect = CGRect(x: rightPaneX, y: 0, width: rightPaneW, height: H)
            finishMetalLayout(cssW: cssW, cssH: cssH, mode: .portrait, showDeck: true, modalHostRect: modalRect)
        }
    }

    private func finishMetalLayout(
        cssW: Double,
        cssH: Double,
        mode: LayoutMode,
        showDeck: Bool,
        modalHostRect: CGRect = .zero
    ) {
        mtkView.frame = crtScreenView.bounds

        let scale = Double(view.window?.screen.scale ?? UIScreen.main.scale)
        let cappedDpr: Double = (cssW <= 480) ? min(scale, 2.5) : ((cssW * cssH > 1_800_000) ? min(scale, 1.5) : min(scale, 2.0))
        let targetDrawableSize = CGSize(width: round(cssW * cappedDpr), height: round(cssH * cappedDpr))
        if mtkView.contentScaleFactor != CGFloat(cappedDpr) {
            mtkView.contentScaleFactor = CGFloat(cappedDpr)
        }
        if targetDrawableSize != lastDrawableSize {
            lastDrawableSize = targetDrawableSize
            mtkView.drawableSize = targetDrawableSize
        }

        let canvasInStage = crtScreenView.convert(crtScreenView.bounds, to: stageView)
        let deckInStage = touchDeckView.isHidden ? .zero : touchDeckView.convert(touchDeckView.bounds, to: stageView)

        if !touchDeckView.isHidden {
            let deckBounds = touchDeckView.bounds
            if deckDotsLayer.frame != deckBounds {
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                deckDotsLayer.frame = deckBounds
                deckGlowLayer.frame = deckBounds
                deckLineLayer.frame = deckBounds
                CATransaction.commit()
            }
        }

        coordinator.updateViewportMetrics(
            cssW: cssW,
            cssH: cssH,
            dpr: cappedDpr,
            layoutMode: mode,
            touchDeckVisible: showDeck,
            canvasFrameInStage: canvasInStage,
            touchDeckFrameInStage: deckInStage,
            modalHostRect: modalHostRect
        )
    }

    // MARK: - Button Actions

    @objc private func handleQuickPause() { coordinator.togglePause() }
    @objc private func handleOpenSettings() { coordinator.openSettings() }
}

/// Root view that reads `UIView.reservedRegions(kind:)` inside `UIView.updateConstraints()` per
/// Apple's UIKit documentation so UIKit automatically re-triggers layout when occlusions or fold
/// divisions change without needing `UIHingeInteraction`.
private final class CabinetRootView: UIView {
    override func updateConstraints() {
        if #available(iOS 27.1, *) {
            _ = reservedRegions(kind: .occlusion)
            _ = reservedRegions(kind: .division)
            setNeedsLayout()
        }
        super.updateConstraints()
    }
}

// MARK: - Pure Frameless Layout & Occlusion Math (Shared by CabinetViewController & Unit Tests)

struct TopBandOcclusionResult: Equatable {
    let fullWidthMaxY: Double
    let cornerMaxY: Double
    let leftClear: Double
    let rightClear: Double
}

enum CabinetLayoutMath {
    static func classifyLayoutMode(width: Double, height: Double) -> LayoutMode {
        let isShortLandscape = (height < 635) && (width > height * 1.15)
        let isCompactPortrait = !isShortLandscape && width < 640
        return isShortLandscape ? .landscape : (isCompactPortrait ? .portrait : .tablet)
    }

    static func hasValidFoldSplit(
        division: CGRect,
        width: Double,
        height: Double,
        safeTop: Double = 0
    ) -> Bool {
        guard division.width > 1, division.height > 1 else { return false }
        let isHoriz = division.width > division.height
        // Horizontal fold (Tabletop): top pane must fit topBar (max(14, safeTop) + 34) + 152pt min CRT + 16pt margin
        let minTopPaneH = max(14.0, safeTop) + 34.0 + 152.0 + 16.0
        return isHoriz
            ? (Double(division.minY) >= minTopPaneH && (height - Double(division.maxY)) >= 120)
            : (Double(division.minX) >= 170 && (width - Double(division.maxX)) >= 150)
    }

    /// Computes the visible modal host rectangle, intersecting a folded pane with the keyboard-reduced
    /// SwiftUI GeometryReader visible area so Save/Skip never fall behind the software keyboard.
    static func resolveFoldedModalRect(paneRect: CGRect, visibleSize: CGSize) -> CGRect {
        let fullVisible = CGRect(origin: .zero, size: visibleSize)
        guard paneRect.width > 120, paneRect.height > 120 else { return fullVisible }
        let inter = paneRect.intersection(fullVisible)
        if !inter.isNull, inter.width >= 160, inter.height >= 120 {
            return inter
        }
        return fullVisible
    }

    static func resolveTopBandOcclusions(
        occlusions: [CGRect],
        paneMinX: Double = 0,
        paneWidth: Double,
        maxMinY: Double,
        baseLeftPad: Double,
        baseRightPad: Double
    ) -> TopBandOcclusionResult {
        let paneMaxX = paneMinX + paneWidth
        let paneCenterX = paneMinX + paneWidth * 0.5
        var fullWidthMaxY = 0.0
        var cornerMaxY = 0.0
        var leftClear = baseLeftPad
        var rightClear = baseRightPad

        for occ in occlusions {
            guard Double(occ.minY) < maxMinY, Double(occ.maxY) > 2 else { continue }
            let clippedMinX = max(paneMinX, Double(occ.minX))
            let clippedMaxX = min(paneMaxX, Double(occ.maxX))
            let clippedW = clippedMaxX - clippedMinX
            guard clippedW > 1 else { continue }

            // Treat full-width bands (>= 60% pane width) AND centered cutouts straddling the pane midline
            // as vertical top-band occlusions; only true left/right corner cutouts shrink horizontal margins.
            let crossesCenter = clippedMinX < paneCenterX && clippedMaxX > paneCenterX
            if clippedW >= paneWidth * 0.60 || crossesCenter {
                fullWidthMaxY = max(fullWidthMaxY, Double(occ.maxY))
            } else {
                cornerMaxY = max(cornerMaxY, Double(occ.maxY))
                let localMidX = ((clippedMinX + clippedMaxX) * 0.5) - paneMinX
                if localMidX < paneWidth * 0.5 {
                    leftClear = max(leftClear, (clippedMaxX - paneMinX) + 8.0)
                } else {
                    rightClear = max(rightClear, (paneMaxX - clippedMinX) + 8.0)
                }
            }
        }

        return TopBandOcclusionResult(
            fullWidthMaxY: fullWidthMaxY,
            cornerMaxY: cornerMaxY,
            leftClear: leftClear,
            rightClear: rightClear
        )
    }
}
