import { randomInt } from 'crypto';
import { fileURLToPath } from 'node:url';

export const CAPTCHA_CHARACTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const FONT_FAMILY = 'Snoojote CAPTCHA';
const FONT_PATH = fileURLToPath(new URL('../assets/DejaVuSansMono-Bold.ttf', import.meta.url));
let fontRegistered = false;

export class CaptchaService {
    public generateCaptchaText(length = 5): string {
        let result = '';
        for (let i = 0; i < length; i++) {
            result += CAPTCHA_CHARACTERS.charAt(randomInt(CAPTCHA_CHARACTERS.length));
        }
        return result;
    }

    public async drawCaptchaImage(text: string): Promise<Buffer> {
        const { default: Canvas } = await import('canvas');
        if (!fontRegistered) {
            Canvas.registerFont(FONT_PATH, { family: FONT_FAMILY, weight: 'bold' });
            fontRegistered = true;
        }
        const width = 400;
        const height = 150;
        const canvas = Canvas.createCanvas(width, height);
        const ctx = canvas.getContext('2d');

        // Background
        ctx.fillStyle = '#23272A';
        ctx.fillRect(0, 0, width, height);

        // Noise Lines
        for (let i = 0; i < 25; i++) {
            ctx.strokeStyle = Math.random() > 0.5 ? '#99AAB5' : '#7289DA';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.moveTo(Math.random() * width, Math.random() * height);
            ctx.lineTo(Math.random() * width, Math.random() * height);
            ctx.stroke();
        }

        // Text
        ctx.font = `bold 60px "${FONT_FAMILY}"`;
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const spacing = 48;
        const startX = (width - (text.length - 1) * spacing) / 2;
        for (let i = 0; i < text.length; i++) {
            ctx.save();
            const rotation = (Math.random() - 0.5) * 0.4;
            ctx.translate(startX + i * spacing, height / 2);
            ctx.rotate(rotation);
            ctx.fillText(text[i], 0, 0);
            ctx.restore();
        }
        return canvas.toBuffer();
    }
}

export default new CaptchaService();
