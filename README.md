<p align="center">
  <img src="mail/branding/graphpost/default256.png" alt="" width="128">
</p>

<h1 align="center">GraphPost O365</h1>

<p align="center">
  Thunderbird für Microsoft 365: Shared Mailboxes ohne eigenes Passwort,<br>
  Outlook-Kalender und Kontakte mit Schreibzugriff, vier wählbare Designs.
</p>

<p align="center">
  <a href="https://github.com/RcRaCk2k/thunderbird-desktop/releases">Download</a> ·
  <a href="#shared-mailbox-einrichten">Shared Mailbox einrichten</a> ·
  <a href="#designs">Designs</a> ·
  <a href="#selbst-bauen">Selbst bauen</a>
</p>

![Hauptfenster von GraphPost O365 im Design Slate](mail/branding/graphpost/readme/design-slate.png)

GraphPost O365 basiert auf dem Quellcode von [Mozilla Thunderbird](https://github.com/thunderbird/thunderbird-desktop) und spricht mit Microsoft 365 über die Microsoft-Graph-API. Die übrigen Funktionen von Thunderbird sind weiterhin enthalten.

> [!WARNING]
> GraphPost O365 ist eine **Vorabversion** auf Basis des Thunderbird-Entwicklungszweigs (164.0a1). Die Programme sind nicht signiert und aktualisieren sich nicht automatisch. Der Versand aus einer Shared Mailbox ist noch nicht mit einem echten Microsoft-365-Tenant getestet.

## Was GraphPost anders macht

Verglichen mit dem Thunderbird-Entwicklungszweig vom 27.12.2026 (164.0a1):

| | Thunderbird | GraphPost O365 |
|---|---|---|
| **Shared Mailbox über Graph** | möglich | möglich, **mit der Anmeldung eines vorhandenen Kontos** |
| **Graph-Termine ändern und löschen** | nein | ja |
| **Serientermine aus Graph** | nein | ja, mit Ausnahmen und abgesagten Terminen |
| **Outlook-Kontakte aus Graph** | nur vorbereitet, noch ohne Kontakte | ja, mit Anlegen, Ändern und Löschen, auch aus Shared Mailboxes |
| **Designs für das Hauptfenster** | ein Aussehen | Slate, Graphite, Paper und Klassisch |
| **Profil** | Thunderbird-Profil | eigenes Profil, parallel zu Thunderbird nutzbar |

### Shared Mailboxes ohne eigene Anmeldung

Ein freigegebenes Postfach wie `info@firma.example` hat in der Regel kein eigenes Passwort. GraphPost richtet es als eigenes Konto mit eigenen Ordnern ein und meldet sich dafür mit dem Konto einer Person an, die Zugriff auf das Postfach hat. Ein zweites Anmeldefenster erscheint nicht.

### Outlook-Kalender

- Termine anlegen, ändern und löschen, auch in Kalendern mit Offline-Unterstützung
- Ort, Beschreibung und ganztägige Termine
- Serientermine samt Ausnahmen und abgesagten Einzelterminen
- Teilnehmer: Legst du einen Termin mit Teilnehmern an, verschickt Microsoft 365 die Einladungen
- Fehlt die Berechtigung für den Kalender, fragt GraphPost beim Hinzufügen nach einer neuen Anmeldung. E-Mail funktioniert währenddessen weiter.

![Wochenansicht des Kalenders mit Beispielterminen](mail/branding/graphpost/readme/calendar-week.png)

### Outlook-Kontakte

- Kontakte aus dem eigenen Postfach und aus Shared Mailboxes, jeder Kontaktordner als eigenes Adressbuch
- Kontakte anlegen, ändern und löschen, auch offline: Änderungen werden später nachgesendet
- Wurde ein Kontakt gleichzeitig in Outlook geändert, führt GraphPost beide Änderungen Feld für Feld zusammen
- Automatischer Abgleich alle 30 Minuten oder jederzeit über das Kontextmenü des Adressbuchs

So richtest du sie ein:

1. Öffne das Adressbuch, klicke auf **+** und wähle die Synchronisation der bestehenden Konten.
2. Wähle das Postfach aus. Steht dort „Anmelden“, fehlt noch die Berechtigung für Kontakte. Melde dich dann einmal neu an.
3. Hake die gewünschten Ordner an.

Je nach Einstellung des Microsoft-365-Tenants muss ein Administrator den Berechtigungen `Contacts.ReadWrite` und `Contacts.ReadWrite.Shared` zustimmen. Kontaktfotos, Verteilerlisten, Faxnummern und eigene Felder werden nicht abgeglichen.

## Shared Mailbox einrichten

**Voraussetzung:** Dein Benutzer hat Vollzugriff auf das freigegebene Postfach. Das stellt der Microsoft-365-Administrator im Exchange Admin Center ein.

**1. Eigenes Konto anlegen.** Falls noch nicht geschehen, richte zuerst dein eigenes Microsoft-365-Postfach ein. Wähle dabei den Kontotyp **Microsoft Graph** und melde dich im Browserfenster von Microsoft an.

**2. Weiteres Konto hinzufügen.** Öffne im Menü ☰ **Konto hinzufügen**. Gib einen Namen und die Adresse der **Shared Mailbox** ein und klicke auf **Manuelle Einrichtung**, nicht auf „Weiter“.

<img src="mail/branding/graphpost/readme/shared-mailbox-1.png" width="600" alt="Kontenverwaltung mit Name und Adresse der Shared Mailbox, darunter der Link Manuelle Einrichtung">

**3. Microsoft auswählen** und auf **Konto einrichten** klicken.

<img src="mail/branding/graphpost/readme/shared-mailbox-2.png" width="600" alt="Auswahl des E-Mail-Kontotyps, Microsoft ist ausgewählt">

**4. Dienst-URL eingeben:** `https://graph.microsoft.com/`, dann **Einstellungen suchen**.

<img src="mail/branding/graphpost/readme/shared-mailbox-3.png" width="600" alt="Exchange-Einstellungen mit der Dienst-URL https://graph.microsoft.com/">

**5. Vorhandene Anmeldung verwenden.** Unter **Anmeldung eines vorhandenen Kontos wiederverwenden** muss dein **eigenes** Konto stehen. Klicke auf **Verbinden**.

<img src="mail/branding/graphpost/readme/shared-mailbox-4.png" width="600" alt="Kontotyp Microsoft Graph, als vorhandene Anmeldung ist das eigene Konto ausgewählt">

Die Shared Mailbox erscheint danach als eigenes Konto in der Ordnerliste.

> [!TIP]
> Steht in Schritt 5 „Benutzernamen eingeben“ (in der Vorabversion 1 immer der Fall), wähle dein eigenes Konto in der Liste aus. Sonst wird statt der Shared Mailbox dein eigenes Postfach eingerichtet. Fehlt die Auswahl ganz, ist noch kein Konto über Microsoft Graph angemeldet: Beginne dann mit Schritt 1.

## Designs

Unter **Einstellungen → Erscheinungsbild → Design** wählst du das Aussehen des Hauptfensters. Die Änderung wirkt sofort, ohne Neustart. Alle Designs gibt es hell und dunkel.

![Auswahl des Designs in den Einstellungen](mail/branding/graphpost/readme/settings-design.png)

| Slate (Standard) | Slate, dunkel |
|---|---|
| ![Slate](mail/branding/graphpost/readme/design-slate.png) | ![Slate im dunklen Modus](mail/branding/graphpost/readme/design-slate-dark.png) |
| Dunkle Navigation über die volle Höhe, weißer Inhalt | Folgt der Einstellung des Systems |

| Graphite | Paper |
|---|---|
| ![Graphite](mail/branding/graphpost/readme/design-graphite.png) | ![Paper](mail/branding/graphpost/readme/design-paper.png) |
| Hellgrauer Rahmen, weißer Lesebereich | Eine weiße Fläche mit feinen Linien |

| Klassisch |
|---|
| ![Klassisch](mail/branding/graphpost/readme/design-classic.png) |
| Das bisherige Aussehen von Thunderbird |

Bei hohem Kontrast und mit installierten Themes bleibt das klassische Aussehen erhalten.

## Installation

Fertige Pakete für Windows und Linux, auf Deutsch und Englisch, liegen unter [Releases](https://github.com/RcRaCk2k/thunderbird-desktop/releases).

- **Windows:** Installer starten oder ZIP entpacken und `thunderbird.exe` öffnen. Weil das Programm nicht signiert ist, warnt SmartScreen beim ersten Start. Über „Weitere Informationen“ → „Trotzdem ausführen“ geht es weiter.
- **Linux:** Archiv entpacken und `thunderbird/thunderbird` starten. Für den Eintrag im Anwendungsmenü im entpackten Ordner `sh graphposto365-install.sh` ausführen.

Das Profil liegt unter `%APPDATA%\GraphPostO365` bzw. `~/.graphpost-o365`. Ein vorhandenes Thunderbird bleibt unberührt.

## Selbst bauen

GraphPost wird wie Thunderbird gebaut: Dieses Repository liegt als `comm/` im [Firefox-Quellcode](https://github.com/mozilla-firefox/firefox). Die Grundlagen stehen in der [Anleitung von Thunderbird](https://developer.thunderbird.net/thunderbird-development/building-thunderbird).

```bash
git clone https://github.com/mozilla-firefox/firefox.git
cd firefox
git clone -b release/graphpost-o365 https://github.com/RcRaCk2k/thunderbird-desktop.git comm
```

`mozconfig` im Ordner `firefox`:

```
ac_add_options --enable-project=comm/mail
ac_add_options --enable-optimize
ac_add_options --with-branding=comm/mail/branding/graphpost
ac_add_options --disable-updater
```

```bash
./mach build
./mach run

# Deutsches Paket. "package" ist nach jeder Änderung nötig, weil die
# Übersetzung auf dem fertigen englischen Paket aufbaut.
./mach package
comm/mail/branding/graphpost/prepare-l10n.sh de
./mach build installers-de
```

## Mitmachen

Fehler und Wünsche zu GraphPost gehören in die [Issues](https://github.com/RcRaCk2k/thunderbird-desktop/issues), Pull Requests bitte gegen `release/graphpost-o365`. Fehler, die auch im normalen Thunderbird auftreten, meldest du besser direkt [bei Thunderbird](https://bugzilla.mozilla.org/enter_bug.cgi?product=Thunderbird).

## Lizenz und Marken

Der Quellcode steht unter der [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/). Die Symbole der neuen Designs stammen aus Material Symbols von Google (Apache License 2.0). Die Designs hat [jonasprechtl](https://github.com/jonasprechtl) beigetragen.

GraphPost O365 ist ein unabhängiges Projekt und steht in keiner Verbindung zu Mozilla, MZLA Technologies oder Microsoft. Thunderbird ist eine Marke der Mozilla Foundation, Microsoft 365 und Outlook sind Marken von Microsoft.
