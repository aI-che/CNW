import 'package:flutter/material.dart';

import '../services/local_packet_store.dart';
import '../services/mesh_controller.dart';
import 'theme.dart';

/// Emergency Contacts management screen ("Yakınlarım").
///
/// Displays saved contacts alongside their 8-byte salted SHA-256 privacy hash
/// (`SECURITY.md` §2), reassuring users that raw phone numbers are never
/// broadcast over the mesh network.
class ContactsScreen extends StatefulWidget {
  const ContactsScreen({
    super.key,
    required this.controller,
  });

  final MeshController controller;

  @override
  State<ContactsScreen> createState() => _ContactsScreenState();
}

class _ContactsScreenState extends State<ContactsScreen> {
  final TextEditingController _nameController = TextEditingController();
  final TextEditingController _phoneController = TextEditingController();

  @override
  void dispose() {
    _nameController.dispose();
    _phoneController.dispose();
    super.dispose();
  }

  Future<void> _addContact() async {
    final name = _nameController.text.trim();
    final phone = _phoneController.text.trim();
    if (name.isEmpty || phone.isEmpty) return;

    await widget.controller.addContact(name: name, phoneNumber: phone);
    _nameController.clear();
    _phoneController.clear();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: widget.controller,
      builder: (BuildContext context, _) {
        final contacts = widget.controller.contacts;
        return ListView(
          padding: const EdgeInsets.all(16),
          children: <Widget>[
            Container(
              padding: const EdgeInsets.all(12),
              decoration: CnwTheme.glassDecoration(
                backgroundColor: CnwTheme.infoBlue.withAlpha(28),
                borderColor: CnwTheme.infoBlue.withAlpha(110),
                borderRadius: 12,
              ),
              child: const Row(
                children: <Widget>[
                  Icon(Icons.lock_outline_rounded, color: CnwTheme.infoBlue),
                  SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      'Gizlilik Koruması: Mesh ağında açık telefon numarası dolaşmaz; yalnızca tuzlu SHA-256 özeti (8 byte) gönderilir.',
                      style: TextStyle(fontSize: 12),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
            CnwGlassCard(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  const Text(
                    'Acil Durum Yakını Ekle',
                    style: TextStyle(
                      fontWeight: FontWeight.w800,
                      fontSize: 14,
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    key: const Key('contact_name_input'),
                    controller: _nameController,
                    decoration: InputDecoration(
                      isDense: true,
                      labelText: 'Ad Soyad',
                      hintText: 'Örn. Ayşe Yılmaz',
                      filled: true,
                      fillColor: CnwTheme.bgDark,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(10),
                      ),
                    ),
                  ),
                  const SizedBox(height: 10),
                  TextField(
                    key: const Key('contact_phone_input'),
                    controller: _phoneController,
                    keyboardType: TextInputType.phone,
                    decoration: InputDecoration(
                      isDense: true,
                      labelText: 'Telefon veya E-posta',
                      hintText: '+90 532 000 00 00',
                      filled: true,
                      fillColor: CnwTheme.bgDark,
                      border: OutlineInputBorder(
                        borderRadius: BorderRadius.circular(10),
                      ),
                    ),
                  ),
                  const SizedBox(height: 12),
                  FilledButton.icon(
                    key: const Key('add_contact_button'),
                    style: FilledButton.styleFrom(
                      backgroundColor: CnwTheme.safeGreen,
                      foregroundColor: Colors.black,
                    ),
                    onPressed: _addContact,
                    icon: const Icon(Icons.person_add_alt_1_rounded),
                    label: const Text(
                      'Yakını Kaydet',
                      style: TextStyle(fontWeight: FontWeight.w800),
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(height: 14),
            Text(
              'Kayıtlı Yakınlar (${contacts.length})',
              style: const TextStyle(
                color: CnwTheme.textSecondary,
                fontSize: 12,
                fontWeight: FontWeight.w700,
              ),
            ),
            const SizedBox(height: 8),
            if (contacts.isEmpty)
              const CnwGlassCard(
                child: Text(
                  'Henüz acil durum yakını eklenmedi. SOS veya Güvendeyim gönderdiğinizde kayıtlı yakınlarınıza otomatik bildirim gider.',
                  style: TextStyle(color: CnwTheme.textSecondary, fontSize: 13),
                ),
              )
            else
              ...contacts.map(_buildContactCard),
          ],
        );
      },
    );
  }

  Widget _buildContactCard(EmergencyContact contact) {
    return CnwGlassCard(
      margin: const EdgeInsets.only(bottom: 8),
      padding: EdgeInsets.zero,
      child: ListTile(
        leading: const CircleAvatar(
          backgroundColor: CnwTheme.surfaceDark,
          child: Icon(Icons.person_rounded, color: CnwTheme.safeGreen),
        ),
        title: Text(
          contact.name,
          style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 14),
        ),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text(
              contact.maskedPhone,
              style: const TextStyle(
                color: CnwTheme.textSecondary,
                fontSize: 12,
              ),
            ),
            Text(
              'SHA-256: ${contact.contactHash}',
              style: const TextStyle(
                fontFamily: 'monospace',
                color: CnwTheme.infoBlue,
                fontSize: 11,
              ),
            ),
          ],
        ),
        trailing: IconButton(
          icon: const Icon(Icons.delete_outline, color: CnwTheme.sosRed),
          onPressed: () {
            widget.controller.removeContact(contact.id);
          },
        ),
      ),
    );
  }
}
