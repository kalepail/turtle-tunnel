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

final class CabinetButton: UIButton {
    private let dotView = UIView()
    private var accentColor: UIColor = UIColor(red: 0.30, green: 1.0, blue: 0.53, alpha: 1.0)
    private var isLedOn: Bool = true
    private var lastTitle: String = ""

    init(title: String, identifier: String) {
        super.init(frame: .zero)
        accessibilityIdentifier = identifier
        backgroundColor = UIColor(red: 0.125, green: 0.145, blue: 0.17, alpha: 1.0)
        layer.cornerRadius = 7
        layer.borderWidth = 1
        layer.borderColor = UIColor(red: 0.22, green: 0.25, blue: 0.29, alpha: 1.0).cgColor

        var config = UIButton.Configuration.plain()
        config.contentInsets = NSDirectionalEdgeInsets(top: 7, leading: 20, bottom: 7, trailing: 10)
        configuration = config

        titleLabel?.font = UIFont.monospacedSystemFont(ofSize: 11, weight: .bold)
        setTitleColor(UIColor(red: 0.78, green: 0.83, blue: 0.87, alpha: 1.0), for: .normal)
        setTitleColor(.white, for: .highlighted)
        setTitle(title, for: .normal)
        lastTitle = title

        dotView.translatesAutoresizingMaskIntoConstraints = false
        dotView.layer.cornerRadius = 3.5
        dotView.isUserInteractionEnabled = false
        addSubview(dotView)
        NSLayoutConstraint.activate([
            dotView.widthAnchor.constraint(equalToConstant: 7),
            dotView.heightAnchor.constraint(equalToConstant: 7),
            dotView.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 8),
            dotView.centerYAnchor.constraint(equalTo: centerYAnchor),
            heightAnchor.constraint(greaterThanOrEqualToConstant: 40),
        ])
        applyLed()
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    func update(title: String, isOn: Bool, accent: UIColor) {
        if title != lastTitle {
            setTitle(title, for: .normal)
            lastTitle = title
        }
        isLedOn = isOn
        accentColor = accent
        applyLed()
    }

    private func applyLed() {
        dotView.backgroundColor = isLedOn ? accentColor : UIColor(red: 0.28, green: 0.31, blue: 0.35, alpha: 1.0)
        dotView.layer.shadowColor = isLedOn ? accentColor.cgColor : UIColor.clear.cgColor
        dotView.layer.shadowOpacity = isLedOn ? 0.9 : 0
        dotView.layer.shadowRadius = 4
        dotView.layer.shadowOffset = .zero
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
    private var lastDeckPuckVisible: Bool = false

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
    private let touchDeckHairline = UIView()
    private let touchDeckHint = UILabel()
    private let deckAnchorView = UIView()
    private let deckPuckView = UIView()

    private let controlsBar = UIStackView()
    private let btnSeed = CabinetButton(title: "SEED: 01", identifier: "btnSeed")
    private let btnAuto = CabinetButton(title: "AI: OFF", identifier: "btnAuto")
    private let btnPhosphor = CabinetButton(title: "CRT: RGB", identifier: "btnPhosphor")
    private let btnSfx = CabinetButton(title: "SFX: OFF", identifier: "btnSfx")
    private let btnPause = CabinetButton(title: "PAUSE", identifier: "btnPause")
    private let btnPerf = CabinetButton(title: "PERF", identifier: "btnPerf")

    // Accessibility probe label for automated iPad UI/performance tests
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

    public override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 4.0 / 255.0, green: 7.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        setupHierarchy()
        bindCoordinator()
        coordinator.attachMetalView(mtkView)
        if #available(iOS 27.1, *) {
            // Re-run layout when fold status/angle changes on iPhone Duo even when bounds stay unchanged
            let hinge = UIHingeInteraction { [weak self] _, _ in
                self?.view.setNeedsUpdateConstraints()
                self?.view.setNeedsLayout()
            }
            view.addInteraction(hinge)
        }
        view.setNeedsUpdateConstraints()
        becomeFirstResponder()
    }

    public override func updateViewConstraints() {
        super.updateViewConstraints()
        // Apple's UIView.reservedRegions(kind:) guidance tracks active regions during updateConstraints();
        // reading regions here keeps layout fresh on camera/occlusion-only changes without bounds shifts.
        if #available(iOS 27.1, *) {
            _ = view.reservedRegions(kind: .occlusion)
            _ = view.reservedRegions(kind: .division)
        }
        view.setNeedsLayout()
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
            case .keyboardSpacebar, .keyboardReturnOrEnter:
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

        touchDeckView.backgroundColor = UIColor(red: 10.0 / 255.0, green: 13.0 / 255.0, blue: 16.0 / 255.0, alpha: 1.0)
        touchDeckView.layer.cornerRadius = 0
        touchDeckView.layer.borderWidth = 0
        touchDeckView.clipsToBounds = true
        touchDeckView.isUserInteractionEnabled = false
        touchDeckView.accessibilityIdentifier = "touchDeck"
        housingView.addSubview(touchDeckView)

        touchDeckHairline.backgroundColor = UIColor.white.withAlphaComponent(0.08)
        touchDeckHairline.isUserInteractionEnabled = false
        touchDeckView.addSubview(touchDeckHairline)

        touchDeckHint.text = "DRAG TO STEER"
        touchDeckHint.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .semibold)
        touchDeckHint.textColor = UIColor(red: 0.71, green: 0.78, blue: 0.74, alpha: 0.5)
        touchDeckHint.textAlignment = .center
        touchDeckView.addSubview(touchDeckHint)

        deckAnchorView.frame = CGRect(x: -100, y: -100, width: 12, height: 12)
        deckAnchorView.layer.cornerRadius = 6
        deckAnchorView.layer.borderWidth = 1
        deckAnchorView.alpha = 0
        touchDeckView.addSubview(deckAnchorView)

        deckPuckView.frame = CGRect(x: -100, y: -100, width: 44, height: 44)
        deckPuckView.layer.cornerRadius = 22
        deckPuckView.layer.borderWidth = 1.5
        deckPuckView.alpha = 0
        touchDeckView.addSubview(deckPuckView)

        controlsBar.axis = .horizontal
        controlsBar.alignment = .center
        controlsBar.distribution = .fillProportionally
        controlsBar.spacing = 6
        housingView.addSubview(controlsBar)

        btnSeed.addTarget(self, action: #selector(handleSeed), for: .touchUpInside)
        btnAuto.addTarget(self, action: #selector(handleAuto), for: .touchUpInside)
        btnPhosphor.addTarget(self, action: #selector(handlePhosphor), for: .touchUpInside)
        btnSfx.addTarget(self, action: #selector(handleSfx), for: .touchUpInside)
        btnPause.addTarget(self, action: #selector(handlePause), for: .touchUpInside)
        btnPerf.addTarget(self, action: #selector(handlePerf), for: .touchUpInside)
        [btnSeed, btnAuto, btnPhosphor, btnSfx, btnPause, btnPerf].forEach { controlsBar.addArrangedSubview($0) }

        stateProbeLabel.frame = CGRect(x: 0, y: 0, width: 1, height: 1)
        stateProbeLabel.alpha = 0.01
        stateProbeLabel.isUserInteractionEnabled = false
        stateProbeLabel.accessibilityIdentifier = "stateProbe"
        view.addSubview(stateProbeLabel)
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

        coordinator.onDeckPuckUpdate = { [weak self] visible, anchor, puck in
            guard let self else { return }
            if visible {
                self.deckAnchorView.center = anchor
                self.deckPuckView.center = puck
                if !self.lastDeckPuckVisible {
                    self.deckAnchorView.alpha = 0.45
                    self.deckPuckView.alpha = 0.85
                    self.lastDeckPuckVisible = true
                }
            } else if self.lastDeckPuckVisible {
                self.deckAnchorView.alpha = 0
                self.deckPuckView.alpha = 0
                self.lastDeckPuckVisible = false
            }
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
        deckAnchorView.layer.borderColor = accent.cgColor
        deckPuckView.layer.borderColor = accent.cgColor
        deckPuckView.backgroundColor = accent.withAlphaComponent(0.16)

        let compact = (s.layoutMode == .portrait || s.layoutMode == .landscape)
        seedLabel.text = compact ? "S:\(s.shortSeedTag)" : "SEED: \(s.activeSeed)"
        brandTitle.isHidden = compact

        btnSeed.update(title: "SEED: \(s.shortSeedTag)", isOn: true, accent: accent)
        btnAuto.update(title: "AI: \(s.autoPlayEnabled ? "ON" : "OFF")", isOn: s.autoPlayEnabled, accent: accent)
        btnPhosphor.update(title: p.label, isOn: true, accent: accent)
        btnSfx.update(title: "SFX: \(s.sfxEnabled ? "ON" : "OFF")", isOn: s.sfxEnabled, accent: accent)
        btnPause.update(title: s.gameState == .paused ? "RESUME" : "PAUSE", isOn: s.gameState == .paused, accent: accent)
        btnPerf.update(title: "PERF", isOn: s.perfHudVisible, accent: accent)

        quickPauseBtn.setTitle(s.gameState == .paused ? ">" : "||", for: .normal)
        quickPauseBtn.setTitleColor(s.gameState == .paused ? accent : UIColor(red: 0.78, green: 0.83, blue: 0.87, alpha: 1.0), for: .normal)
        touchDeckHint.alpha = (s.gameState == .playing) ? 0.22 : 0.52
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

        // Fallback occlusion inference on iOS 17–26 (or before regions populate on first pass).
        // Treat top Notch / Dynamic Island as a full-width top band (matching iOS 27.2's real
        // UIView.ReservedRegion.occlusion semantics) so buttons NEVER collide with expanded
        // Live Activities (230-250pt) or wide legacy notches (iPhone 11/12/mini up to 246pt).
        if occlusions.isEmpty {
            let w = bounds.width
            let h = bounds.height
            if h >= w && safe.top >= 40 {
                occlusions.append(CGRect(x: 0, y: 0, width: w, height: safe.top))
            } else if w > h {
                if safe.left >= 40 {
                    occlusions.append(CGRect(x: 0, y: (h - 166) * 0.5, width: safe.left, height: 166))
                }
                if safe.right >= 40 {
                    occlusions.append(CGRect(x: w - safe.right, y: (h - 166) * 0.5, width: safe.right, height: 166))
                }
            }
        }

        return DisplayRegions(occlusions: occlusions, activeDivision: activeDivision)
    }

    private func layoutCabinet() {
        let safe = view.safeAreaInsets
        let fullBounds = view.bounds
        let fullW = Double(fullBounds.width)
        let fullH = Double(fullBounds.height)
        guard fullW > 100, fullH > 100 else { return }

        stageView.frame = fullBounds
        housingView.frame = fullBounds

        let regions = resolveDisplayRegions(bounds: fullBounds, safe: safe)
        let fullSafeTop = Double(safe.top)
        let fullSafeBottom = Double(safe.bottom)
        let hairlineH: Double = 1.0 / Double(max(1.0, view.window?.screen.scale ?? UIScreen.main.scale))

        // Active fold layout (iPhone Duo Tabletop / Book pose via UIView.ReservedRegion.Kind.division).
        // Split across both panes when both have playable room; if an active fold leaves only ONE
        // playable pane (e.g. a narrow partial Split View / Book fold), constrain the flat cabinet
        // inside that unobstructed pane so the CRT never crosses the hinge.
        var activeBounds = fullBounds
        var activeOcclusions = regions.occlusions
        var modalHostRect: CGRect = .zero
        var safeTop = fullSafeTop
        var safeBottom = fullSafeBottom

        if let div = regions.activeDivision, div.width > 1, div.height > 1 {
            if CabinetLayoutMath.hasValidFoldSplit(division: div, width: fullW, height: fullH, safeTop: fullSafeTop) {
                layoutFoldedCabinet(W: fullW, H: fullH, safeTop: fullSafeTop, safeBottom: fullSafeBottom, hairlineH: hairlineH, division: div, occlusions: regions.occlusions)
                return
            }
            if let pane = CabinetLayoutMath.singlePlayablePaneIfActiveFold(division: div, bounds: fullBounds) {
                activeBounds = pane
                housingView.frame = pane
                activeOcclusions = regions.occlusions.compactMap { occ in
                    let inter = occ.intersection(pane)
                    guard !inter.isNull, inter.width > 1, inter.height > 1 else { return nil }
                    return inter.offsetBy(dx: -pane.minX, dy: -pane.minY)
                }
                safeTop = max(0, fullSafeTop - Double(pane.minY))
                safeBottom = max(0, fullSafeBottom - Double(fullBounds.maxY - pane.maxY))
                modalHostRect = pane
            }
        }

        let paneW = Double(activeBounds.width)
        let paneH = Double(activeBounds.height)

        // Determine unified layout mode from active edge-to-edge bounds (never shrinking by iPhone Duo's
        // 84pt empty side-bar safeAreaInset when status bar is hidden!).
        // Honor regular horizontalSizeClass so iPhone Duo flat inner portrait (669x951) keeps the full 6-button bezel.
        let mode = CabinetLayoutMath.classifyLayoutMode(
            width: paneW,
            height: paneH,
            isRegularWidth: traitCollection.horizontalSizeClass == .regular && activeBounds == fullBounds
        )
        let W = paneW
        let H = paneH
        let occlusions = activeOcclusions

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
            controlsBar.isHidden = true
        } else if mode == .portrait {
            // Portrait Full-Bleed: phones (SE, Notch, Dynamic Island) + iPhone Duo Outer Portrait.
            let occResult = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneWidth: W,
                maxMinY: 96,
                baseLeftPad: 12.0,
                baseRightPad: Double(safe.right) >= 40 ? 22.0 : 12.0
            )

            let rowH = 38.0
            let topPad = max(occResult.fullWidthMaxY, safeTop > 0 ? safeTop : 4.0)
            let cornerMaxY = occResult.cornerMaxY
            let topBarH = max(topPad + rowH, cornerMaxY > 0 ? ceil(cornerMaxY) + 2.0 : 0.0)

            topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
            topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)

            let leftClear = occResult.leftClear
            let rightClear = occResult.rightClear

            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            quickPauseBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -2)
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -2, bottom: -10, right: -10)

            let cy = (cornerMaxY > topPad + rowH)
                ? min(topBarH - 20.0, max(topPad + 18.0, topBarH * 0.5))
                : (topPad + rowH * 0.5)
            brandBadge.frame = CGRect(x: leftClear, y: cy - 11, width: 48, height: 22)
            powerLed.frame = CGRect(x: Double(brandBadge.frame.maxX) + 7, y: cy - 3.5, width: 7, height: 7)
            sysBtn.frame = CGRect(x: W - rightClear - 48, y: cy - 16, width: 48, height: 32)
            quickPauseBtn.frame = CGRect(x: Double(sysBtn.frame.minX) - 6 - 44, y: cy - 16, width: 44, height: 32)
            let seedX = Double(powerLed.frame.maxX) + 6
            seedLabel.frame = CGRect(x: seedX, y: cy - 11, width: max(36, Double(quickPauseBtn.frame.minX) - seedX - 6), height: 22)
            seedLabel.textAlignment = .left

            // Full-Bleed Edge-to-Edge CRT + Seamless Full-Bleed Touch Deck (0 dead black gaps!)
            let crtTopY = topBarH
            let availW = W
            let availH = max(180, H - crtTopY)

            let baseRatio = (W <= 430) ? 0.565 : 0.585
            var targetRatio = baseRatio
            let maxDeckAboveHome = 136.0
            let minDeckAboveHome = 84.0
            let maxDeckTotal = maxDeckAboveHome + safeBottom
            let minDeckTotal = minDeckAboveHome + safeBottom

            let fullWidthCellW = availW / Double(SimConst.cols)
            var fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)

            // Reclaim tall full-screen height into a taller CRT down to classic 0.485 VGA/terminal proportions
            let targetCrtH = availH - maxDeckTotal
            if targetCrtH > fullWidthCanvasH {
                let idealRatio = (fullWidthCellW * Double(SimConst.rows)) / targetCrtH
                targetRatio = max(0.485, min(baseRatio, idealRatio))
                fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
            }

            var crtAvailH = max(152, availH - safeBottom)
            if availH - fullWidthCanvasH >= 54 {
                showDeck = true
                // Always reserve at least minDeckTotal (84pt above home indicator) so Split View & Duo Outer stay comfortable
                let deckReserve = min(maxDeckTotal, max(minDeckTotal, availH - fullWidthCanvasH))
                crtAvailH = max(152, availH - deckReserve)
            } else if availH >= 420 + minDeckTotal {
                // Wide/short portrait like iPhone Duo Outer (466x678): keep a clean 84pt+ thumb pad
                showDeck = true
                crtAvailH = availH - minDeckTotal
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
                // Center hint cleanly in the active thumb zone above the home indicator
                let hintAreaH = max(24, deckH - safeBottom)
                touchDeckHint.frame = CGRect(x: 0, y: 0, width: W, height: hintAreaH)
            } else {
                showDeck = false
                touchDeckView.isHidden = true
            }
            controlsBar.isHidden = true
        } else {
            // Wide / Tablet / iPhone Duo Inner Flat: Full-Bleed Edge-to-Edge Arcade Cabinet
            // Respect full-width top occlusions (e.g., iPadOS 26/27 Windowed Apps traffic-light bar (0,0,W,32))
            // and corner occlusions (e.g., active inner camera) so controls never collide.
            let occResult = CabinetLayoutMath.resolveTopBandOcclusions(
                occlusions: occlusions,
                paneWidth: W,
                maxMinY: 84,
                baseLeftPad: 14.0,
                baseRightPad: 14.0
            )
            let leftPad = occResult.leftClear
            let rightPad = occResult.rightClear
            let topPad = max(10, max(safeTop, occResult.fullWidthMaxY))
            let topRowH = 38.0
            let topBarH = max(topPad + topRowH, occResult.cornerMaxY > 0 ? ceil(occResult.cornerMaxY) + 2.0 : 0.0)
            let botPad = max(10, safeBottom)
            let controlsBarH = 44.0

            topBarView.frame = CGRect(x: 0, y: 0, width: W, height: topBarH)
            topBarHairline.frame = CGRect(x: 0, y: topBarH - hairlineH, width: W, height: hairlineH)

            let cy = topPad + topRowH * 0.5
            brandBadge.frame = CGRect(x: leftPad, y: cy - 11, width: 52, height: 22)
            brandTitle.frame = CGRect(x: Double(brandBadge.frame.maxX) + 10, y: topPad, width: 190, height: topRowH)
            quickPauseBtn.isHidden = true
            sysBtn.isHidden = false
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -10)
            sysBtn.frame = CGRect(x: W - rightPad - 54, y: cy - 16, width: 54, height: 32)
            powerLed.frame = CGRect(x: Double(sysBtn.frame.minX) - 16, y: cy - 3.5, width: 7, height: 7)
            let seedLeft = Double(brandTitle.frame.maxX) + 8
            seedLabel.frame = CGRect(x: seedLeft, y: topPad, width: max(80, Double(powerLed.frame.minX) - seedLeft - 8), height: topRowH)
            seedLabel.textAlignment = .right

            let controlsY = H - botPad - controlsBarH
            let availW = max(240, W - 8)
            var availH = max(220, controlsY - topBarH - 8)
            let targetRatio = 0.605

            var maxTabletDeckH = 0.0
            if H > W * 1.1 {
                let fullWidthCellW = availW / Double(SimConst.cols)
                let fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
                let remainingH = availH - fullWidthCanvasH
                if remainingH >= 80 {
                    showDeck = true
                    maxTabletDeckH = min(144, max(80, remainingH - 8))
                    availH = max(fullWidthCanvasH, availH - maxTabletDeckH - 8)
                }
            }

            let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
            let cellW = cellH * targetRatio
            cssW = max(162, floor(cellW * Double(SimConst.cols)))
            cssH = max(152, floor(cellH * Double(SimConst.rows)))

            let middleSpace = controlsY - topBarH
            if showDeck {
                let deckH = min(144, max(64, middleSpace - cssH - 8))
                let wellY = topBarH + floor(max(0, (middleSpace - cssH - deckH - 8) * 0.5))
                wellView.frame = CGRect(x: 0, y: wellY, width: W, height: cssH)
                crtScreenView.frame = CGRect(x: floor((W - cssW) * 0.5), y: 0, width: cssW, height: cssH)

                let deckY = wellY + cssH + 4
                touchDeckView.isHidden = false
                touchDeckView.frame = CGRect(x: 0, y: deckY, width: W, height: deckH)
                touchDeckHairline.frame = CGRect(x: 0, y: 0, width: W, height: hairlineH)
                touchDeckHint.frame = touchDeckView.bounds
            } else {
                touchDeckView.isHidden = true
                let wellY = topBarH + floor(max(0, (middleSpace - cssH) * 0.5))
                wellView.frame = CGRect(x: 0, y: wellY, width: W, height: cssH)
                crtScreenView.frame = CGRect(x: floor((W - cssW) * 0.5), y: 0, width: cssW, height: cssH)
            }

            controlsBar.isHidden = false
            let barW = min(W - max(leftPad, rightPad) * 2, max(cssW, 560))
            controlsBar.frame = CGRect(x: floor((W - barW) * 0.5), y: controlsY, width: barW, height: controlsBarH)
        }

        finishMetalLayout(cssW: cssW, cssH: cssH, mode: mode, showDeck: showDeck, modalHostRect: modalHostRect)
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
        let botPad = max(10, safeBottom)
        let controlsBarH = 44.0

        if isHorizontalFold {
            // Tabletop / Clamshell: Upper pane = pure unobstructed CRT, Lower pane = Touch Deck + Hardware Console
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
            brandBadge.frame = CGRect(x: leftPad, y: cy - 11, width: 52, height: 22)
            brandTitle.frame = CGRect(x: Double(brandBadge.frame.maxX) + 10, y: cy - topRowH * 0.5, width: 180, height: topRowH)
            quickPauseBtn.isHidden = true
            sysBtn.isHidden = false
            sysBtn.hitSlop = UIEdgeInsets(top: -10, left: -8, bottom: -10, right: -10)
            sysBtn.frame = CGRect(x: W - rightPad - 52, y: cy - 15, width: 52, height: 30)
            powerLed.frame = CGRect(x: Double(sysBtn.frame.minX) - 14, y: cy - 3.5, width: 7, height: 7)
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
            let controlsY = H - botPad - controlsBarH
            let deckH = max(48, controlsY - lowerY - 8)
            touchDeckView.isHidden = false
            touchDeckView.frame = CGRect(x: 0, y: lowerY, width: W, height: deckH)
            touchDeckHairline.frame = CGRect(x: 0, y: 0, width: W, height: hairlineH)
            touchDeckHint.frame = touchDeckView.bounds

            controlsBar.isHidden = false
            let barW = min(W - 48, 680)
            controlsBar.frame = CGRect(x: floor((W - barW) * 0.5), y: controlsY, width: barW, height: controlsBarH)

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
            touchDeckView.isHidden = false
            touchDeckView.frame = CGRect(x: rightPaneX, y: deckY, width: rightPaneW, height: deckH)
            touchDeckHairline.frame = CGRect(x: 0, y: 0, width: rightPaneW, height: hairlineH)
            touchDeckHint.frame = CGRect(x: 0, y: 0, width: rightPaneW, height: max(24, deckH - safeBottom))
            controlsBar.isHidden = true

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
    @objc private func handleSeed() { coordinator.cycleSeed() }
    @objc private func handleAuto() { coordinator.toggleAutoPlay() }
    @objc private func handlePhosphor() { coordinator.cyclePhosphor() }
    @objc private func handleSfx() { coordinator.toggleSfx() }
    @objc private func handlePause() { coordinator.togglePause() }
    @objc private func handlePerf() { coordinator.togglePerfHud() }
}

// MARK: - Pure Frameless Layout & Occlusion Math (Shared by CabinetViewController & Unit Tests)

struct TopBandOcclusionResult: Equatable {
    let fullWidthMaxY: Double
    let cornerMaxY: Double
    let leftClear: Double
    let rightClear: Double
}

enum CabinetLayoutMath {
    static func classifyLayoutMode(
        width: Double,
        height: Double,
        isRegularWidth: Bool
    ) -> LayoutMode {
        let isShortLandscape = (height < 635) && (width > height * 1.15)
        let isCompactPortrait = !isShortLandscape && (width < 640 || (!isRegularWidth && width < 680))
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

    /// When an active hinge intersects the window but only one side is large enough to hold
    /// the cabinet (e.g. a partial 500x669 Book split with left=120pt and right=356pt),
    /// returns that unobstructed playable pane so flat layout never draws across the hinge.
    static func singlePlayablePaneIfActiveFold(division: CGRect, bounds: CGRect) -> CGRect? {
        guard division.width > 1, division.height > 1 else { return nil }
        let isHoriz = division.width > division.height
        let paneA: CGRect
        let paneB: CGRect
        if isHoriz {
            paneA = CGRect(x: bounds.minX, y: bounds.minY, width: bounds.width, height: max(0, division.minY - bounds.minY))
            paneB = CGRect(x: bounds.minX, y: division.maxY, width: bounds.width, height: max(0, bounds.maxY - division.maxY))
        } else {
            paneA = CGRect(x: bounds.minX, y: bounds.minY, width: max(0, division.minX - bounds.minX), height: bounds.height)
            paneB = CGRect(x: division.maxX, y: bounds.minY, width: max(0, bounds.maxX - division.maxX), height: bounds.height)
        }
        let best = (paneA.width * paneA.height >= paneB.width * paneB.height) ? paneA : paneB
        return (best.width >= 200 && best.height >= 240) ? best : nil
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
