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

public final class CabinetViewController: UIViewController {
    private let coordinator: GameCoordinator
    private var cancellables: Set<AnyCancellable> = []
    private var isInActiveFlight: Bool = false
    private var lastDrawableSize: CGSize = .zero
    private var lastDeckPuckVisible: Bool = false

    private let stageView = TouchStageView()
    private let housingView = UIView()
    private let topBarView = UIView()
    private let brandBadge = UILabel()
    private let brandTitle = UILabel()
    private let seedLabel = UILabel()
    private let powerLed = UIView()
    private let quickPauseBtn = UIButton(type: .system)
    private let sysBtn = UIButton(type: .system)

    private let wellView = UIView()
    private let crtScreenView = UIView()
    private let mtkView = MTKView()

    private let touchDeckView = UIView()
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
        view.backgroundColor = UIColor(red: 8.0 / 255.0, green: 9.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
        setupHierarchy()
        bindCoordinator()
        coordinator.attachMetalView(mtkView)
        becomeFirstResponder()
    }

    public override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        becomeFirstResponder()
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

        housingView.backgroundColor = UIColor(red: 0.095, green: 0.105, blue: 0.125, alpha: 1.0)
        housingView.layer.cornerRadius = 18
        housingView.layer.borderWidth = 1
        housingView.layer.borderColor = UIColor(red: 0.21, green: 0.23, blue: 0.27, alpha: 1.0).cgColor
        housingView.layer.shadowColor = UIColor.black.cgColor
        housingView.layer.shadowOpacity = 0.85
        housingView.layer.shadowRadius = 24
        housingView.layer.shadowOffset = CGSize(width: 0, height: 12)
        housingView.isMultipleTouchEnabled = true
        housingView.isUserInteractionEnabled = true
        stageView.addSubview(housingView)

        topBarView.backgroundColor = .clear
        topBarView.isMultipleTouchEnabled = true
        housingView.addSubview(topBarView)

        brandBadge.text = "TT-84"
        brandBadge.font = UIFont.monospacedSystemFont(ofSize: 10, weight: .bold)
        brandBadge.textAlignment = .center
        brandBadge.backgroundColor = UIColor(red: 0.07, green: 0.08, blue: 0.10, alpha: 1.0)
        brandBadge.layer.cornerRadius = 4
        brandBadge.layer.borderWidth = 1
        brandBadge.layer.borderColor = UIColor(red: 0.23, green: 0.26, blue: 0.30, alpha: 1.0).cgColor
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

        powerLed.layer.cornerRadius = 4
        topBarView.addSubview(powerLed)

        configureQuickButton(quickPauseBtn, title: "||", identifier: "btnQuickPause")
        quickPauseBtn.addTarget(self, action: #selector(handleQuickPause), for: .touchUpInside)
        topBarView.addSubview(quickPauseBtn)

        configureQuickButton(sysBtn, title: "SYS", identifier: "btnSettings")
        sysBtn.addTarget(self, action: #selector(handleOpenSettings), for: .touchUpInside)
        topBarView.addSubview(sysBtn)

        wellView.backgroundColor = UIColor(red: 7.0 / 255.0, green: 9.0 / 255.0, blue: 11.0 / 255.0, alpha: 1.0)
        wellView.layer.cornerRadius = 14
        wellView.layer.borderWidth = 1.5
        wellView.layer.borderColor = UIColor(red: 0.05, green: 0.06, blue: 0.08, alpha: 1.0).cgColor
        wellView.isUserInteractionEnabled = false
        housingView.addSubview(wellView)

        crtScreenView.backgroundColor = UIColor(red: 4.0 / 255.0, green: 7.0 / 255.0, blue: 6.0 / 255.0, alpha: 1.0)
        crtScreenView.layer.cornerRadius = 8
        crtScreenView.clipsToBounds = true
        crtScreenView.isUserInteractionEnabled = false
        wellView.addSubview(crtScreenView)

        mtkView.isUserInteractionEnabled = false
        mtkView.accessibilityIdentifier = "crtCanvas"
        crtScreenView.addSubview(mtkView)

        touchDeckView.backgroundColor = UIColor(red: 7.0 / 255.0, green: 9.0 / 255.0, blue: 11.0 / 255.0, alpha: 0.92)
        touchDeckView.layer.cornerRadius = 12
        touchDeckView.layer.borderWidth = 1
        touchDeckView.layer.borderColor = UIColor.white.withAlphaComponent(0.08).cgColor
        touchDeckView.clipsToBounds = true
        touchDeckView.isUserInteractionEnabled = false
        touchDeckView.accessibilityIdentifier = "touchDeck"
        housingView.addSubview(touchDeckView)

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

    // MARK: - Adaptive Layout (Phone Portrait, Short Landscape, iPad Portrait & Landscape)

    private func layoutCabinet() {
        let safe = view.safeAreaInsets
        let fullBounds = view.bounds
        guard fullBounds.width > 100, fullBounds.height > 100 else { return }

        stageView.frame = fullBounds
        let padTop = max(14, safe.top)
        let padBottom = max(10, safe.bottom)
        let padLeft = max(8, safe.left)
        let padRight = max(8, safe.right)

        let vw = Double(fullBounds.width - padLeft - padRight)
        let vh = Double(fullBounds.height - padTop - padBottom)

        let isShortLandscape = (vh < 635) && (vw > vh * 1.15)
        let isCompactPortrait = (vw < 680) && !isShortLandscape
        let mode: LayoutMode = isShortLandscape ? .landscape : (isCompactPortrait ? .portrait : .tablet)

        let housingPadX: Double = (mode == .portrait || mode == .landscape) ? 6 : 14
        let housingPadY: Double = (mode == .portrait || mode == .landscape) ? 6 : 12
        let wellPad: Double = (mode == .portrait || mode == .landscape) ? 3 : 6

        var availW = max(200, vw - (housingPadX + wellPad) * 2)
        var availH = max(180, vh - (housingPadY + wellPad) * 2)
        var targetRatio = 0.605
        var showDeck = false
        let topBarH: Double = (mode == .portrait) ? 46 : 36
        let controlsBarH: Double = 46

        let maxPhoneDeckH: Double = 144.0
        if mode == .portrait {
            availH = max(180, availH - topBarH - 6)
            let baseRatio = (vw <= 430) ? 0.565 : 0.585
            targetRatio = baseRatio
            let fullWidthCellW = availW / Double(SimConst.cols)
            var fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
            // Native full-screen iPhones lack browser toolbars; cap the thumb pad to ~144pt
            // and reclaim surplus vertical room into a taller CRT down to classic 0.495 terminal proportions.
            let targetCanvasH = availH - maxPhoneDeckH - 8
            if targetCanvasH > fullWidthCanvasH {
                let idealRatio = (fullWidthCellW * Double(SimConst.rows)) / targetCanvasH
                targetRatio = max(0.495, min(baseRatio, idealRatio))
                fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
            }
            let remainingH = availH - fullWidthCanvasH
            if remainingH >= 54 {
                showDeck = true
                let deckReserve = min(maxPhoneDeckH, max(54, remainingH - 8))
                availH = max(fullWidthCanvasH, availH - deckReserve)
            }
        } else if mode == .landscape {
            let railW = min(130, max(86, floor(vw * 0.145)))
            availW = max(180, availW - railW * 2 - 12)
            targetRatio = 0.605
        } else {
            let topAndBot = topBarH + controlsBarH + 14
            availH = max(220, availH - topAndBot)
            targetRatio = 0.605
            if vh > vw * 1.1 {
                let fullWidthCellW = availW / Double(SimConst.cols)
                let fullWidthCanvasH = (fullWidthCellW / targetRatio) * Double(SimConst.rows)
                let remainingH = availH - fullWidthCanvasH
                if remainingH >= 96 {
                    showDeck = true
                    let deckReserve = min(180, max(84, remainingH - 10))
                    availH = max(fullWidthCanvasH, availH - deckReserve)
                }
            }
        }

        let cellH = min(availH / Double(SimConst.rows), availW / (Double(SimConst.cols) * targetRatio))
        let cellW = cellH * targetRatio
        let cssW = max(162, floor(cellW * Double(SimConst.cols)))
        let cssH = max(152, floor(cellH * Double(SimConst.rows)))

        let wellW = cssW + wellPad * 2
        let wellH = cssH + wellPad * 2

        if mode == .landscape {
            let housingW = vw
            let housingH = vh
            housingView.frame = CGRect(x: floor(Double(padLeft)), y: floor(Double(padTop)), width: floor(housingW), height: floor(housingH))
            let railW = (housingW - wellW - housingPadX * 2 - 12) * 0.5
            topBarView.frame = CGRect(x: housingPadX, y: housingPadY, width: max(78, railW), height: housingH - housingPadY * 2)
            brandBadge.frame = CGRect(x: (topBarView.bounds.width - 54) * 0.5, y: 4, width: 54, height: 22)
            seedLabel.frame = CGRect(x: 2, y: 32, width: topBarView.bounds.width - 4, height: 18)
            seedLabel.textAlignment = .center
            powerLed.frame = CGRect(x: (topBarView.bounds.width - 8) * 0.5, y: 54, width: 8, height: 8)
            quickPauseBtn.isHidden = false
            sysBtn.isHidden = false
            let btnW = min(92, topBarView.bounds.width - 8)
            quickPauseBtn.frame = CGRect(x: (topBarView.bounds.width - btnW) * 0.5, y: topBarView.bounds.height - 96, width: btnW, height: 42)
            sysBtn.frame = CGRect(x: (topBarView.bounds.width - btnW) * 0.5, y: topBarView.bounds.height - 46, width: btnW, height: 42)

            wellView.frame = CGRect(
                x: floor((housingW - wellW) * 0.5),
                y: floor((housingH - wellH) * 0.5),
                width: wellW,
                height: wellH
            )
            touchDeckView.isHidden = true
            controlsBar.isHidden = true
        } else {
            let contentW = (mode == .portrait) ? vw : min(vw, max(wellW + housingPadX * 2, 540))
            let deckH: Double
            if showDeck {
                let extra = vh - housingPadY * 2 - topBarH - wellH - (mode == .tablet ? (controlsBarH + 14) : 4) - 8
                let maxDeck = (mode == .portrait) ? maxPhoneDeckH : 220.0
                deckH = min(maxDeck, max(54, extra))
            } else {
                deckH = 0
            }
            let totalH: Double
            if mode == .portrait {
                totalH = min(vh, housingPadY * 2 + topBarH + 4 + wellH + (showDeck ? deckH + 8 : 0))
            } else {
                totalH = min(vh, housingPadY * 2 + topBarH + wellH + (showDeck ? deckH + 8 : 0) + controlsBarH + 14)
            }
            let hx = floor(Double(padLeft) + (vw - contentW) * 0.5)
            let hy = floor(Double(padTop) + (vh - totalH) * 0.5)
            housingView.frame = CGRect(x: hx, y: hy, width: floor(contentW), height: floor(totalH))

            let innerW = Double(housingView.bounds.width) - housingPadX * 2
            topBarView.frame = CGRect(x: housingPadX, y: housingPadY, width: innerW, height: topBarH)
            brandBadge.frame = CGRect(x: 2, y: (topBarH - 22) * 0.5, width: 52, height: 22)
            brandTitle.frame = CGRect(x: 62, y: 0, width: 180, height: topBarH)

            if mode == .portrait {
                quickPauseBtn.isHidden = false
                sysBtn.isHidden = false
                sysBtn.frame = CGRect(x: innerW - 50, y: (topBarH - 42) * 0.5, width: 50, height: 42)
                quickPauseBtn.frame = CGRect(x: innerW - 104, y: (topBarH - 42) * 0.5, width: 48, height: 42)
                powerLed.frame = CGRect(x: 62, y: (topBarH - 8) * 0.5, width: 8, height: 8)
                seedLabel.frame = CGRect(x: 76, y: 0, width: innerW - 188, height: topBarH)
                seedLabel.textAlignment = .left
            } else {
                quickPauseBtn.isHidden = true
                sysBtn.isHidden = false
                sysBtn.frame = CGRect(x: innerW - 52, y: (topBarH - 32) * 0.5, width: 52, height: 32)
                powerLed.frame = CGRect(x: innerW - 68, y: (topBarH - 8) * 0.5, width: 8, height: 8)
                seedLabel.frame = CGRect(x: 246, y: 0, width: max(80, innerW - 322), height: topBarH)
                seedLabel.textAlignment = .right
            }

            let wellY = floor(housingPadY + topBarH + 4)
            wellView.frame = CGRect(
                x: floor((Double(housingView.bounds.width) - wellW) * 0.5),
                y: wellY,
                width: wellW,
                height: wellH
            )

            var nextY = wellY + wellH + 8
            if showDeck {
                touchDeckView.isHidden = false
                let deckW = (mode == .portrait) ? innerW : wellW
                let actualDeckH = deckH
                touchDeckView.frame = CGRect(x: floor((Double(housingView.bounds.width) - deckW) * 0.5), y: floor(nextY), width: floor(deckW), height: floor(actualDeckH))
                touchDeckHint.frame = touchDeckView.bounds
                nextY += floor(actualDeckH) + 8
            } else {
                touchDeckView.isHidden = true
            }

            if mode == .tablet {
                controlsBar.isHidden = false
                let barW = min(innerW, max(wellW, 500))
                controlsBar.frame = CGRect(x: floor((Double(housingView.bounds.width) - barW) * 0.5), y: floor(nextY), width: floor(barW), height: controlsBarH)
            } else {
                controlsBar.isHidden = true
            }
        }

        housingView.layer.shadowPath = UIBezierPath(roundedRect: housingView.bounds, cornerRadius: housingView.layer.cornerRadius).cgPath
        crtScreenView.frame = CGRect(x: wellPad, y: wellPad, width: cssW, height: cssH)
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
            touchDeckFrameInStage: deckInStage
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
