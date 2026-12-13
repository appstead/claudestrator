# The Claudestrator icon (vscode/media/icon.svg) in 3D, for the social preview and the README banner: its terracotta
# tile with bevelled edges and the cream glyph standing on it, lit from the top left, on a transparent background with
# its shadow. Renders logo.png beside this file:
#   /Applications/Blender.app/Contents/MacOS/Blender -b -P .github/art/logo.py
import math
import os
import re

import bmesh
import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, 'logo.png')

# The glyph as icon.svg draws it, in its own units (24 across, y down): twelve rays, a centre, three strokes, three nodes.
RAYS = (
    'M12.83 7.60 L12.45 1.65 A0.45 0.45 0 0 0 11.55 1.65 L11.17 7.60Z M12.72 8.02 L14.72 3.78 A0.45 0.45 0 0 0 13.95 3.33 L11.28 7.18Z '
    'M12.42 8.32 L17.05 5.20 A0.45 0.45 0 0 0 16.60 4.43 L11.58 6.88Z M12.00 8.43 L16.54 8.05 A0.45 0.45 0 0 0 16.54 7.15 L12.00 6.77Z '
    'M11.58 8.32 L16.82 10.90 A0.45 0.45 0 0 0 17.27 10.12 L12.42 6.88Z M11.28 8.02 L14.01 11.98 A0.45 0.45 0 0 0 14.79 11.53 L12.72 7.18Z '
    'M11.17 7.60 L11.55 13.04 A0.45 0.45 0 0 0 12.45 13.04 L12.83 7.60Z M11.28 7.18 L9.28 11.42 A0.45 0.45 0 0 0 10.05 11.87 L12.72 8.02Z '
    'M11.58 6.88 L6.62 10.19 A0.45 0.45 0 0 0 7.07 10.96 L12.42 8.32Z M12.00 6.77 L7.39 7.15 A0.45 0.45 0 0 0 7.39 8.05 L12.00 8.43Z '
    'M12.42 6.88 L7.35 4.40 A0.45 0.45 0 0 0 6.90 5.17 L11.58 8.32Z M12.72 7.18 L10.02 3.27 A0.45 0.45 0 0 0 9.24 3.72 L11.28 8.02Z'
)
CENTRE = ((12, 7.6), 1.92)
STROKES = (((12, 14.6), (5.6, 19.1)), ((12, 14.6), (12, 19.6)), ((12, 14.6), (18.4, 19.1)))
STROKE_WIDTH = 1.4
NODES = (((4.6, 19.9), 1.5), ((12, 20.9), 1.5), ((19.4, 19.9), 1.5))
# The tile, in glyph units: icon.svg's 480px square at 16px, with its 108px corners, under the glyph's scale of 16.5.
TILE_MIN = ((16 - 58) / 16.5, (16 - 54) / 16.5)
TILE_SIZE = 480 / 16.5
TILE_RADIUS = 108 / 16.5
TILE_DEPTH = 2.6
GLYPH_HEIGHT = 0.9

CX = TILE_MIN[0] + TILE_SIZE / 2
CY = TILE_MIN[1] + TILE_SIZE / 2


def to_world(p):
    """A point of the SVG (y down) on the tile's plane, centred on the tile."""
    return (p[0] - CX, CY - p[1])


def srgb(hex_colour):
    """A colour as written in the SVG, in Blender's linear space."""
    def lin(c):
        c /= 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return tuple(lin(int(hex_colour[i:i + 2], 16)) for i in (1, 3, 5)) + (1.0,)


def arc(p1, p2, r, steps=10):
    """The points of the round tip from p1 to p2 (a half circle of radius r, bulging away from the centre)."""
    mx, my = (p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2
    a1 = math.atan2(p1[1] - my, p1[0] - mx)
    pts = []
    for i in range(1, steps):
        a = a1 - math.pi * i / steps
        pts.append((mx + r * math.cos(a), my + r * math.sin(a)))
    return pts


def ray_outlines():
    out = []
    for sub in re.findall(r'M[^Z]+Z', RAYS):
        nums = [float(n) for n in re.findall(r'-?\d+(?:\.\d+)?', sub)]
        p0, p1 = (nums[0], nums[1]), (nums[2], nums[3])
        r = nums[4]
        p2, p3 = (nums[9], nums[10]), (nums[11], nums[12])
        out.append([p0, p1, *arc(p1, p2, r), p2, p3])
    return out


def circle(c, r, steps=72):
    return [(c[0] + r * math.cos(2 * math.pi * i / steps), c[1] + r * math.sin(2 * math.pi * i / steps)) for i in range(steps)]


def capsule(a, b, w, steps=16):
    """A stroke with round caps, as an outline."""
    ang = math.atan2(b[1] - a[1], b[0] - a[0])
    h = w / 2
    pts = []
    for i in range(steps + 1):
        t = ang + math.pi / 2 + math.pi * i / steps
        pts.append((a[0] + h * math.cos(t), a[1] + h * math.sin(t)))
    for i in range(steps + 1):
        t = ang - math.pi / 2 + math.pi * i / steps
        pts.append((b[0] + h * math.cos(t), b[1] + h * math.sin(t)))
    return pts


def rounded_square(x0, y0, size, r, steps=24):
    pts = []
    corners = ((x0 + size - r, y0 + r, -math.pi / 2), (x0 + size - r, y0 + size - r, 0), (x0 + r, y0 + size - r, math.pi / 2), (x0 + r, y0 + r, math.pi))
    for cx, cy, start in corners:
        for i in range(steps + 1):
            a = start + (math.pi / 2) * i / steps
            pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return pts


def prism(name, outlines, z0, depth, material, bevel=None):
    """Outlines (SVG units) made solid from z0 up by depth; its edges bevelled when `bevel` is given."""
    bm = bmesh.new()
    for outline in outlines:
        verts = [bm.verts.new((*to_world(p), z0)) for p in outline]
        face = bm.faces.new(verts)
        if face.normal.z < 0:
            face.normal_flip()
        ext = bmesh.ops.extrude_face_region(bm, geom=[face])
        moved = [v for v in ext['geom'] if isinstance(v, bmesh.types.BMVert)]
        bmesh.ops.translate(bm, verts=moved, vec=Vector((0, 0, depth)))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(material)
    if bevel is not None:
        finish(obj, bevel)
    return obj


def finish(obj, bevel):
    """Bevelled edges, smooth where they round and sharp where they meet."""
    mod = obj.modifiers.new('bevel', 'BEVEL')
    mod.width = bevel
    mod.segments = 8
    mod.limit_method = 'ANGLE'
    mod.angle_limit = math.radians(40)
    mod.harden_normals = True
    obj.modifiers.new('normals', 'WEIGHTED_NORMAL')
    for poly in obj.data.polygons:
        poly.use_smooth = True


def union(name, parts):
    """The parts as one solid: where a stroke runs into a node, no seam."""
    target, rest = parts[0], parts[1:]
    coll = bpy.data.collections.new(f'{name}-parts')
    bpy.context.scene.collection.children.link(coll)
    for obj in rest:
        bpy.context.collection.objects.unlink(obj)
        coll.objects.link(obj)
    mod = target.modifiers.new('union', 'BOOLEAN')
    mod.operation = 'UNION'
    mod.operand_type = 'COLLECTION'
    mod.collection = coll
    mod.solver = 'EXACT'
    bpy.context.view_layer.objects.active = target
    bpy.ops.object.modifier_apply(modifier=mod.name)
    for obj in rest:
        bpy.data.objects.remove(obj)
    bpy.data.collections.remove(coll)
    target.name = name
    return target


def tile_material():
    m = bpy.data.materials.new('terracotta')
    m.use_nodes = True
    nodes, links = m.node_tree.nodes, m.node_tree.links
    bsdf = nodes['Principled BSDF']
    coords = nodes.new('ShaderNodeTexCoord')
    mapping = nodes.new('ShaderNodeMapping')
    mapping.inputs['Rotation'].default_value[2] = math.radians(-45)
    mapping.inputs['Location'].default_value[0] = -0.2
    grad = nodes.new('ShaderNodeTexGradient')
    ramp = nodes.new('ShaderNodeValToRGB')
    ramp.color_ramp.elements[0].color = srgb('#E3896A')
    ramp.color_ramp.elements[1].color = srgb('#BD5B3A')
    links.new(coords.outputs['Generated'], mapping.inputs['Vector'])
    links.new(mapping.outputs['Vector'], grad.inputs['Vector'])
    links.new(grad.outputs['Fac'], ramp.inputs['Fac'])
    links.new(ramp.outputs['Color'], bsdf.inputs['Base Color'])
    bsdf.inputs['Roughness'].default_value = 0.42
    bsdf.inputs['Coat Weight'].default_value = 0.35
    bsdf.inputs['Coat Roughness'].default_value = 0.18
    return m


def cream_material():
    m = bpy.data.materials.new('cream')
    m.use_nodes = True
    bsdf = m.node_tree.nodes['Principled BSDF']
    bsdf.inputs['Base Color'].default_value = srgb('#FAF9F5')
    bsdf.inputs['Roughness'].default_value = 0.3
    bsdf.inputs['Coat Weight'].default_value = 0.2
    return m


def area_light(name, location, energy, size, colour=(1, 1, 1)):
    data = bpy.data.lights.new(name, 'AREA')
    data.energy = energy
    data.size = size
    data.color = colour
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.location = location
    direction = Vector((0, 0, TILE_DEPTH)) - obj.location
    obj.rotation_euler = direction.to_track_quat('-Z', 'Y').to_euler()
    return obj


def main():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    tile = prism('tile', [rounded_square(TILE_MIN[0], TILE_MIN[1], TILE_SIZE, TILE_RADIUS)], 0, TILE_DEPTH, tile_material(), 0.9)
    cream = cream_material()
    glyph = [circle(*CENTRE)] + ray_outlines() + [capsule(a, b, STROKE_WIDTH) for a, b in STROKES] + [circle(c, r) for c, r in NODES]
    parts = [prism(f'glyph-{i}', [outline], TILE_DEPTH - 0.05, GLYPH_HEIGHT + 0.05, cream) for i, outline in enumerate(glyph)]
    finish(union('glyph', parts), 0.14)

    # The whole icon leans back and turns a little, so its depth shows.
    pivot = bpy.data.objects.new('pivot', None)
    bpy.context.collection.objects.link(pivot)
    for obj in list(bpy.context.collection.objects):
        if obj is not pivot and obj.type == 'MESH':
            obj.parent = pivot
    pivot.rotation_euler = (math.radians(16), math.radians(-14), math.radians(3))
    pivot.location = (0, 0, 4)

    # The floor only takes its shadow: the background stays transparent.
    bpy.ops.mesh.primitive_plane_add(size=200, location=(0, 0, -2))
    bpy.context.active_object.is_shadow_catcher = True

    cam_data = bpy.data.cameras.new('camera')
    cam_data.lens = 85
    cam = bpy.data.objects.new('camera', cam_data)
    bpy.context.collection.objects.link(cam)
    cam.location = (0, -4, 118)
    cam.rotation_euler = (math.radians(2), 0, 0)
    scene.camera = cam

    area_light('key', (-35, 35, 70), 60000, 40, (1.0, 0.97, 0.93))
    area_light('fill', (45, -25, 50), 18000, 50, (0.93, 0.95, 1.0))
    area_light('rim', (10, 70, 25), 20000, 25, (1.0, 0.92, 0.86))

    world = bpy.data.worlds.new('world')
    world.use_nodes = True
    world.node_tree.nodes['Background'].inputs['Color'].default_value = (0.05, 0.045, 0.04, 1)
    world.node_tree.nodes['Background'].inputs['Strength'].default_value = 1.2
    scene.world = world

    scene.render.engine = 'CYCLES'
    scene.cycles.samples = 160
    scene.cycles.use_denoising = True
    try:
        prefs = bpy.context.preferences.addons['cycles'].preferences
        prefs.compute_device_type = 'METAL'
        prefs.get_devices()
        for d in prefs.devices:
            d.use = True
        scene.cycles.device = 'GPU'
    except Exception:
        scene.cycles.device = 'CPU'
    scene.render.film_transparent = True
    scene.render.resolution_x = 1100
    scene.render.resolution_y = 1100
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA'
    # Standard, not AgX: the brand's terracotta and cream as they are, not tone-mapped away.
    scene.view_settings.view_transform = 'Standard'
    scene.render.filepath = OUT
    bpy.ops.render.render(write_still=True)


main()
