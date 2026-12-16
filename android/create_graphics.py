import os
from PIL import Image, ImageDraw, ImageFont

os.makedirs(r"C:\Gemini\Camera-Dashboard-TV-App\res\drawable", exist_ok=True)
os.makedirs(r"C:\Gemini\Camera-Dashboard-TV-App\res\values", exist_ok=True)
os.makedirs(r"C:\Gemini\Camera-Dashboard-TV-App\src\com\gemini\cameradashboard", exist_ok=True)
os.makedirs(r"C:\Gemini\Camera-Dashboard-TV-App\build", exist_ok=True)

# 1. Generate 320x180 Banner
banner = Image.new("RGBA", (320, 180), (18, 24, 38, 255))
draw = ImageDraw.Draw(banner)

# Gradient background
for y in range(180):
    val = int(18 + (y / 180.0) * 15)
    draw.line([(0, y), (320, y)], fill=(val, val + 6, val + 18, 255))

# Camera lens graphic
draw.rounded_rectangle([(35, 48), (135, 132)], radius=16, fill=(30, 41, 59, 255), outline=(56, 189, 248, 255), width=3)
draw.polygon([(135, 75), (165, 58), (165, 122), (135, 105)], fill=(56, 189, 248, 255))
draw.ellipse([(65, 70), (105, 110)], fill=(15, 23, 42, 255), outline=(56, 189, 248, 255), width=2)
draw.ellipse([(80, 85), (90, 95)], fill=(56, 189, 248, 255))

# Text
try:
    font = ImageFont.truetype("arialbd.ttf", 20)
    font_sub = ImageFont.truetype("arial.ttf", 13)
except:
    font = ImageFont.load_default()
    font_sub = font

draw.text((180, 68), "CAMERAS", fill=(255, 255, 255, 255), font=font)
draw.text((180, 95), "DASHBOARD", fill=(56, 189, 248, 255), font=font_sub)

banner.save(r"C:\Gemini\Camera-Dashboard-TV-App\res\drawable\banner.png", "PNG")

# 2. Generate 128x128 Icon
icon = Image.new("RGBA", (128, 128), (18, 24, 38, 255))
draw_icon = ImageDraw.Draw(icon)
draw_icon.rounded_rectangle([(16, 25), (90, 103)], radius=12, fill=(30, 41, 59, 255), outline=(56, 189, 248, 255), width=3)
draw_icon.polygon([(90, 50), (112, 38), (112, 90), (90, 78)], fill=(56, 189, 248, 255))
draw_icon.ellipse([(40, 51), (66, 77)], fill=(15, 23, 42, 255), outline=(56, 189, 248, 255), width=2)
draw_icon.ellipse([(50, 61), (56, 67)], fill=(56, 189, 248, 255))

icon.save(r"C:\Gemini\Camera-Dashboard-TV-App\res\drawable\icon.png", "PNG")
print("Images created successfully!")
