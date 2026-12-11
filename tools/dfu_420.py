"""Build 4.2 SSD1619 DFU artifacts with the verified nRF52811 layout."""
import argparse
import hashlib
from pathlib import Path
import subprocess
import tempfile

import dfu_release as release


LEGACY_BOOT_SHA256 = '8c3e1dcb7759e4d042b065999b6ac5dc95813cd213b57613edfb37b8b5492eed'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--application', required=True, type=Path)
    outputs = parser.add_mutually_exclusive_group(required=True)
    outputs.add_argument('--output', type=Path, help='application-only OTA ZIP path')
    outputs.add_argument('--release-dir', type=Path, help='directory for full HEX and OTA ZIP')
    parser.add_argument('--bw', action='store_true', help='package the black/white panel variant')
    parser.add_argument('--nrfutil', default='nrfutil')
    parser.add_argument('--mergehex', default='mergehex')
    parser.add_argument('--key', type=Path, default=release.ROOT / 'tools/priv.pem')
    parser.add_argument('--application-version', type=release.parse_u32,
                        help='if specified, must match the compiled APP_VERSION')
    args = parser.parse_args()
    lite_panel = '420-bw' if args.bw else '420'
    legacy = release.ROOT / 'tools/bootloader/bl_nrf52811_xxaa_s112.hex'
    softdevice = (release.ROOT / 'SDK/17.1.0_ddde560/components/softdevice'
                  / 's112/hex/s112_nrf52_7.3.0_softdevice.hex')
    try:
        if hashlib.sha256(legacy.read_bytes().replace(b'\r\n', b'\n')).hexdigest() != LEGACY_BOOT_SHA256:
            raise release.ReleaseError('unexpected legacy bootloader image')
        release.validate_bootloader_uicr(legacy)
        production = release.ROOT / 'tools/bootloader/bl_nrf52811_xxaa_s112_8k.hex'
        if args.release_dir:
            args.output = args.release_dir
            args.name = f'nrf52811_xxaa-ssd1619-{lite_panel}'
            args.bootloader = production
            args.bootloader_config = release.ROOT / 'SDK/17.1.0_ddde560/dfu/sdk_config.h'
            args.softdevice = softdevice
            args.resources_dir = None
            result = release.build_release(args, lite_panel=lite_panel)
            for kind in ('full_hex', 'package'):
                print(args.output.resolve() / result[kind]['path'])
            return
        binary = release.application_binary(args.application)
        application_version = release.application_version_for_binary(args, binary, lite_panel=lite_panel)
        release.audit_softdevice(softdevice)
        release.require_inside('application', release.intel_hex_ranges(args.application),
                               release.APP_START, release.APP_END)
        release.validate_image_vectors('application', args.application, release.APP_START, release.APP_END)
        release.validate_bootloader_signing_key(args.nrfutil, args.key, production)
        output = args.output.resolve()
        if output.suffix.lower() != '.zip':
            raise release.ReleaseError('output must have a .zip extension')
        output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=output.parent) as temp:
            staged = Path(temp) / output.name
            release.run([args.nrfutil, 'pkg', 'generate', '--application', str(args.application),
                         '--key-file', str(args.key), '--hw-version', str(release.HARDWARE_VERSION),
                         '--sd-req', hex(release.SOFTDEVICE_ID), '--application-version',
                         str(application_version), str(staged)])
            release.validate_package_layout(staged, binary)
            info = release.package_info(args.nrfutil, staged)
            if (info['version'], info['hardware'], info['size'], info['softdevice']) != (
                    application_version, release.HARDWARE_VERSION, len(binary), release.SOFTDEVICE_ID):
                raise release.ReleaseError('unexpected DFU manifest values')
            staged.replace(output)
        print(f'4.2 SSD1619 application-only DFU: {output} ({len(binary)} B, version {application_version:#x})')
    except (OSError, ValueError, release.ReleaseError, subprocess.SubprocessError) as error:
        parser.exit(1, f'4.2 DFU: {error}\n')


if __name__ == '__main__':
    main()
