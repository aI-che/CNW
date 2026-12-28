import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'theme.dart';

/// Giant high-contrast Hold-to-SOS button requiring a 2-second continuous press
/// to prevent accidental emergency alerts (`PRD.md` §4.1).
class SosButton extends StatefulWidget {
  const SosButton({
    super.key,
    required this.onSosTriggered,
    this.holdDuration = const Duration(seconds: 2),
    this.isSending = false,
    this.diameter = 224,
  });

  final Future<void> Function() onSosTriggered;
  final Duration holdDuration;
  final bool isSending;
  final double diameter;

  @override
  State<SosButton> createState() => _SosButtonState();
}

class _SosButtonState extends State<SosButton>
    with SingleTickerProviderStateMixin {
  late final AnimationController _holdController;
  bool _isHolding = false;
  bool _triggeredInCurrentHold = false;

  @override
  void initState() {
    super.initState();
    _holdController = AnimationController(
      vsync: this,
      duration: widget.holdDuration,
    )..addStatusListener((AnimationStatus status) {
        if (status == AnimationStatus.completed && !_triggeredInCurrentHold) {
          _triggeredInCurrentHold = true;
          HapticFeedback.heavyImpact();
          unawaited(_fireSos());
        }
      });
  }

  @override
  void didUpdateWidget(covariant SosButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.holdDuration != widget.holdDuration) {
      _holdController.duration = widget.holdDuration;
    }
  }

  @override
  void dispose() {
    _holdController.dispose();
    super.dispose();
  }

  Future<void> _fireSos() async {
    try {
      await widget.onSosTriggered();
    } finally {
      if (mounted) {
        setState(() {
          _isHolding = false;
        });
        _holdController.reset();
      }
    }
  }

  void _onPressStart() {
    if (widget.isSending || _isHolding) return;
    _triggeredInCurrentHold = false;
    setState(() {
      _isHolding = true;
    });
    HapticFeedback.mediumImpact();
    _holdController.forward(from: 0);
  }

  void _onPressCancel() {
    if (!_isHolding || _triggeredInCurrentHold) return;
    setState(() {
      _isHolding = false;
    });
    _holdController.stop();
    _holdController.reset();
  }

  @override
  Widget build(BuildContext context) {
    return Listener(
      key: const Key('sos_hold_button'),
      behavior: HitTestBehavior.opaque,
      onPointerDown: (_) => _onPressStart(),
      onPointerUp: (_) => _onPressCancel(),
      onPointerCancel: (_) => _onPressCancel(),
      child: Semantics(
        button: true,
        label: 'Acil Yardım SOS — Göndermek için 2 saniye basılı tutun',
        child: AnimatedBuilder(
          animation: _holdController,
          builder: (BuildContext context, Widget? child) {
            final progress = _holdController.value;
            final remainingSeconds =
                ((1.0 - progress) * widget.holdDuration.inMilliseconds / 1000)
                    .ceil()
                    .clamp(0, 9);

            final outer = widget.diameter;
            final ring = outer - 4;
            final inner = outer * 0.875;
            final scale = outer / 224.0;

            return Container(
              width: outer,
              height: outer,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                boxShadow: <BoxShadow>[
                  BoxShadow(
                    color: CnwTheme.sosRed.withAlpha(_isHolding ? 166 : 92),
                    blurRadius: (_isHolding ? 36 : 24) * scale,
                    spreadRadius: (_isHolding ? 8 : 2) * scale,
                  ),
                ],
              ),
              child: Stack(
                alignment: Alignment.center,
                children: <Widget>[
                  SizedBox(
                    width: ring,
                    height: ring,
                    child: CircularProgressIndicator(
                      value: _isHolding ? progress : 0,
                      strokeWidth: (10 * scale).clamp(6.0, 10.0),
                      backgroundColor: CnwTheme.sosRedDark.withAlpha(115),
                      valueColor:
                          const AlwaysStoppedAnimation<Color>(Colors.white),
                    ),
                  ),
                  AnimatedScale(
                    scale: _isHolding ? 0.94 : 1.0,
                    duration: const Duration(milliseconds: 120),
                    child: Container(
                      width: inner,
                      height: inner,
                      padding: EdgeInsets.symmetric(horizontal: 8 * scale),
                      decoration: const BoxDecoration(
                        shape: BoxShape.circle,
                        gradient: RadialGradient(
                          colors: <Color>[
                            Color(0xFFF87171),
                            CnwTheme.sosRed,
                            CnwTheme.sosRedDark,
                          ],
                        ),
                      ),
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: <Widget>[
                          Icon(
                            widget.isSending
                                ? Icons.cell_tower
                                : Icons.sos_rounded,
                            size: (56 * scale).clamp(34.0, 56.0),
                            color: Colors.white,
                          ),
                          SizedBox(height: 6 * scale),
                          Text(
                            widget.isSending
                                ? 'YAYINLANIYOR'
                                : _isHolding
                                    ? 'BASILI TUT ($remainingSeconds sn)'
                                    : 'ACİL YARDIM',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Colors.white,
                              fontSize: (18 * scale).clamp(13.0, 18.0),
                              fontWeight: FontWeight.w900,
                              letterSpacing: 0.6,
                            ),
                          ),
                          SizedBox(height: 4 * scale),
                          Text(
                            _isHolding
                                ? 'Bırakmayın'
                                : '2 sn basılı tutun',
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: Colors.white.withAlpha(230),
                              fontSize: (12 * scale).clamp(10.0, 12.0),
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}
