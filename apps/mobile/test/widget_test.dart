import 'package:cnw_mobile/main.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  testWidgets(
    'CnwMobileApp boots cleanly on Linux desktop without hanging on splash screen',
    (WidgetTester tester) async {
      await tester.runAsync(() async {
        await tester.pumpWidget(const CnwMobileApp());
        await Future<void>.delayed(const Duration(milliseconds: 250));
      });
      await tester.pumpAndSettle();

      expect(find.text('CNW Mesh Motoru Başlatılıyor...'), findsNothing);
      expect(find.text('ULAK'), findsOneWidget);
      expect(find.text('ACİL YARDIM'), findsOneWidget);
    },
  );
}
