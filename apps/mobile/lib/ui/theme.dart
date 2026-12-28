import 'package:flutter/material.dart';

/// Unified Obsidian Glassmorphic Command Center palette (`#070B14`)
/// matching `apps/web-map` and `apps/simulator`.
class CnwTheme {
  CnwTheme._();

  static const Color bgDark = Color(0xFF070B14);
  static const Color surfaceDark = Color(0xFF0D1424);
  static const Color cardDark = Color(0xFF111A2E);
  static const Color borderDark = Color(0xFF1E2D4A);

  static const Color sosRed = Color(0xFFEF4444);
  static const Color sosRedDark = Color(0xFFB91C1C);
  static const Color safeGreen = Color(0xFF10B981);
  static const Color safeGreenDark = Color(0xFF047857);
  static const Color warningAmber = Color(0xFFF59E0B);
  static const Color infoBlue = Color(0xFF06B6D4);

  static const Color textPrimary = Color(0xFFF8FAFC);
  static const Color textSecondary = Color(0xFF94A3B8);

  /// Subtle glowing 1px glassmorphic card decoration used across all screens.
  static BoxDecoration glassDecoration({
    Color? borderColor,
    Color? backgroundColor,
    double borderRadius = 16,
    bool glow = false,
  }) {
    final border = borderColor ?? borderDark;
    return BoxDecoration(
      color: backgroundColor ?? cardDark.withAlpha(224),
      borderRadius: BorderRadius.circular(borderRadius),
      border: Border.all(color: border, width: 1),
      boxShadow: glow
          ? <BoxShadow>[
              BoxShadow(
                color: border.withAlpha(56),
                blurRadius: 16,
                spreadRadius: 1,
              ),
            ]
          : null,
    );
  }

  static ThemeData darkTheme() {
    return ThemeData(
      useMaterial3: true,
      brightness: Brightness.dark,
      scaffoldBackgroundColor: bgDark,
      colorScheme: const ColorScheme.dark(
        primary: sosRed,
        secondary: safeGreen,
        tertiary: infoBlue,
        surface: surfaceDark,
        error: sosRed,
        onPrimary: Colors.white,
        onSecondary: Colors.black,
        onSurface: textPrimary,
      ),
      appBarTheme: const AppBarTheme(
        backgroundColor: surfaceDark,
        foregroundColor: textPrimary,
        elevation: 0,
        centerTitle: false,
      ),
      navigationBarTheme: NavigationBarThemeData(
        backgroundColor: surfaceDark,
        indicatorColor: infoBlue.withAlpha(46),
        labelTextStyle: WidgetStateProperty.all(
          const TextStyle(fontSize: 12, fontWeight: FontWeight.w600),
        ),
      ),
    );
  }
}

/// Reusable Obsidian glassmorphic container with subtle 1px glowing border.
class CnwGlassCard extends StatelessWidget {
  const CnwGlassCard({
    super.key,
    required this.child,
    this.padding = const EdgeInsets.all(14),
    this.margin,
    this.borderColor,
    this.glow = false,
  });

  final Widget child;
  final EdgeInsetsGeometry padding;
  final EdgeInsetsGeometry? margin;
  final Color? borderColor;
  final bool glow;

  @override
  Widget build(BuildContext context) {
    return Container(
      margin: margin,
      padding: padding,
      decoration: CnwTheme.glassDecoration(
        borderColor: borderColor,
        glow: glow,
      ),
      child: child,
    );
  }
}
